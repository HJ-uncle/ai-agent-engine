import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = 'ae'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})

import * as database from '../../../storage/sqlite/db.js'
import { ModelsStore } from '../../../storage/sqlite/models.js'
import { describeImageWithVisionProxy } from '../vision-proxy.js'
import type { AgentContext } from '../../../core/agent-context/index.js'

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
)

describe('vision-proxy resolves record UUID to real modelId', () => {
  let directory: string
  let imagePath: string

  beforeEach(async () => {
    await database.closeDb()
    fs.mkdirSync('.e2e-tmp', { recursive: true })
    directory = fs.mkdtempSync(path.resolve('.e2e-tmp/vision-proxy-uuid-'))
    imagePath = path.join(directory, 'sample.png')
    fs.writeFileSync(imagePath, tinyPng)

    for (const [name, value] of Object.entries({
      DATA_DIR: path.join(directory, 'fixture.db'),
      AETHER_ASSOCIATED_DB: path.join(directory, 'fixture.db'),
      AETHER_GLOBAL_DIR: path.join(directory, 'global'),
      LOG_LEVEL: 'silent',
      VISION_PROXY_MODEL: '',
    })) {
      vi.stubEnv(name, value)
    }

    await database.initDb()
  })

  afterEach(async () => {
    await database.closeDb()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    if (
      path.dirname(directory) !== path.resolve('.e2e-tmp') ||
      !path.basename(directory).startsWith('vision-proxy-uuid-')
    ) {
      throw new Error('Unsafe fixture cleanup')
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  })

  it('sends resolved.model (not utilityModel UUID) to upstream API and output text', async () => {
    const store = new ModelsStore()
    const visionRecord = await store.createModel({
      tenantId: 'default',
      modelId: 'gpt-6.3-astra',
      provider: 'openai',
      baseUrl: 'https://vision-proxy.example.test/v1',
      apiKey: 'sk-vision-proxy',
      apiFormat: 'openai',
      isEnabled: true,
    })

    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        calls.push({ url, auth: headers.get('authorization'), body })
        return Response.json({
          id: 'chatcmpl-vp',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: '红色像素块' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      }),
    )

    const ctx = {
      tenantId: 'default',
      sessionId: 'vp-session',
      utilityModel: visionRecord.id,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    const result = await describeImageWithVisionProxy(imagePath, ctx)

    expect(result.success, result.output).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('https://vision-proxy.example.test/v1')
    expect(calls[0].auth).toBe('Bearer sk-vision-proxy')
    expect(calls[0].body.model).toBe('gpt-6.3-astra')
    expect(calls[0].body.model).not.toBe(visionRecord.id)
    expect(result.output).toContain('gpt-6.3-astra')
    expect(result.output).not.toContain(visionRecord.id)
  })

  it('reports real modelId instead of UUID when the selected utilityModel lacks vision capability', async () => {
    const store = new ModelsStore()
    const textOnlyRecord = await store.createModel({
      tenantId: 'default',
      modelId: 'deepseek-chat',
      provider: 'deepseek',
      baseUrl: 'https://text-only.example.test/v1',
      apiKey: 'sk-text-only',
      apiFormat: 'openai',
      isEnabled: true,
    })

    const ctx = {
      tenantId: 'default',
      sessionId: 'vp-session',
      utilityModel: textOnlyRecord.id,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    const result = await describeImageWithVisionProxy(imagePath, ctx)

    expect(result.success).toBe(false)
    expect(result.output).toContain('deepseek-chat')
    expect(result.output).not.toContain(textOnlyRecord.id)
  })
})
