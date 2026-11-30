import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectModelConfig, createAndEnableModel, type ModelPrompt } from '../model-config.js'

const connection = {
  rootUrl: 'http://engine.test',
  apiUrl: 'http://engine.test/api/v1',
  headers: { 'x-test': '1' },
  async close() {},
}

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 200, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const created = {
  id: 'model-1', tenantId: 'default', provider: 'deepseek', modelId: 'deepseek-chat',
  isEnabled: false, apiFormat: 'auto', apiKey: '...7890',
}

function promptFor(values: string[], secretValues: string[], enabled = true): ModelPrompt {
  return {
    ask: vi.fn(async () => values.shift() ?? ''),
    secret: vi.fn(async () => secretValues.shift() ?? ''),
    confirm: vi.fn(async () => enabled),
    write: vi.fn(),
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('CLI model configuration', () => {
  it('creates through POST and enables through PUT without writing SQLite directly', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/models') && init?.method === 'POST') return response(created)
      if (url.endsWith('/models/model-1') && init?.method === 'PUT') return response({ ...created, isEnabled: true })
      throw new Error(`unexpected request: ${url} ${init?.method}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const apiKey = 'sk-test-secret-value'
    const result = await createAndEnableModel(connection, 'default', {
      provider: 'deepseek', modelId: 'deepseek-chat', apiKey,
      baseUrl: 'https://api.deepseek.com/v1', apiFormat: 'auto', displayName: 'DeepSeek',
    })

    expect(result).toMatchObject({ id: 'model-1', isEnabled: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [postUrl, postInit] = fetchMock.mock.calls[0]
    expect(String(postUrl)).toBe('http://engine.test/api/v1/models')
    expect(postInit?.headers).toMatchObject({ 'x-test': '1', 'x-aether-tenant-id': 'default', 'content-type': 'application/json' })
    expect(JSON.parse(String(postInit?.body))).toMatchObject({ provider: 'deepseek', modelId: 'deepseek-chat', apiKey, apiFormat: 'auto' })
    const [putUrl, putInit] = fetchMock.mock.calls[1]
    expect(String(putUrl)).toBe('http://engine.test/api/v1/models/model-1')
    expect(JSON.parse(String(putInit?.body))).toEqual({ isEnabled: true })
  })

  it('does not enable when model creation fails and never exposes the key in the error', async () => {
    const apiKey = 'sk-secret-that-must-not-leak'
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 40001, message: `invalid key ${apiKey}` }), {
      status: 400, headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const failure = createAndEnableModel(connection, 'default', {
      provider: 'custom', modelId: 'fixture', apiKey,
      baseUrl: 'https://example.com/v1', apiFormat: 'openai',
    })
    await expect(failure).rejects.toThrow('已隐藏')
    await expect(failure).rejects.not.toThrow(apiKey)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('collects an interactive configuration without ever sending the secret to normal output', async () => {
    const apiKey = 'sk-1234567890123456'
    const prompt = promptFor([
      'deepseek', 'deepseek-chat', 'https://api.deepseek.com/v1', 'auto', 'DeepSeek CLI',
    ], [apiKey])

    await expect(collectModelConfig(prompt)).resolves.toEqual({
      provider: 'deepseek', modelId: 'deepseek-chat', apiKey,
      baseUrl: 'https://api.deepseek.com/v1', apiFormat: 'auto', displayName: 'DeepSeek CLI',
    })
    expect(prompt.write).not.toHaveBeenCalledWith(expect.stringContaining(apiKey))
  })

  it('allows cancelling before the model is persisted', async () => {
    const prompt = promptFor(['custom', 'fixture', 'https://example.com/v1', 'openai', ''], ['sk-1234567890123456'], false)
    await expect(collectModelConfig(prompt)).resolves.toBeUndefined()
  })
})
