import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = 'ae'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})

import * as database from '../../../../storage/sqlite/db.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { refreshCatalogCapabilities } from '../../../../storage/models/capability-discovery.js'
import { activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { chatRoutes } from '../chat.js'

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
)

function sseResponse(events: unknown[]): Response {
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

describe('chat route resolves model record UUID to real modelId for capabilities and routing', () => {
  let directory: string
  let workspaceDir: string
  let app: FastifyInstance
  let capturedRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }>

  beforeEach(async () => {
    await database.closeDb()
    fs.mkdirSync('.e2e-tmp', { recursive: true })
    directory = fs.mkdtempSync(path.resolve('.e2e-tmp/chat-model-uuid-caps-'))
    workspaceDir = path.join(directory, 'workspace')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.writeFileSync(path.join(workspaceDir, 'sample.png'), tinyPng)

    for (const [name, value] of Object.entries({
      DATA_DIR: path.join(directory, 'fixture.db'),
      AETHER_ASSOCIATED_DB: path.join(directory, 'fixture.db'),
      WORKSPACE_ROOT: workspaceDir,
      MEMORY_DB_PATH: path.join(directory, 'memory.db'),
      AETHER_GLOBAL_DIR: path.join(directory, 'global'),
      SKILLS_ROOT: path.join(directory, 'skills'),
      ENABLE_LONG_TERM_MEMORY: 'false',
      OSM_MODE: 'off',
      LOG_LEVEL: 'silent',
      QA_LOG_ENABLED: 'false',
      LLM_FALLBACK_MODEL: '',
      LLM_SUMMARIZE_MODEL: '',
      LLM_PRIMARY_MODEL: '',
      LLM_MODEL: '',
      VISION_PROXY_MODEL: '',
      HISTORY_BACKEND: 'jsonl',
    })) {
      vi.stubEnv(name, value)
    }

    await database.initDb()
    capturedRequests = []

    app = Fastify()
    app.decorateRequest('authContext', null)
    app.addHook('onRequest', async (request, reply) => {
      Object.assign(request, { authContext: { tenantId: 'default' } })
      reply.raw.setTimeout = () => reply.raw
    })
    await app.register(chatRoutes)
  })

  afterEach(async () => {
    for (const [key, bus] of activeStreams) {
      if (bus.disconnectTimeout) clearTimeout(bus.disconnectTimeout)
      await bus.endOrdered()
      activeStreams.delete(key)
    }
    await app.close()
    await database.closeDb()
    await (await import('../../../../storage/memory/db.js')).closeMemoryDb()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    if (
      path.dirname(directory) !== path.resolve('.e2e-tmp') ||
      !path.basename(directory).startsWith('chat-model-uuid-caps-')
    ) {
      throw new Error('Unsafe fixture cleanup')
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  })

  it('uses real modelId (not record UUID) for built-in vision capability, read_file image reading, and system prompt', async () => {
    const modelsStore = new ModelsStore()
    const record = await modelsStore.createModel({
      tenantId: 'default',
      modelId: 'gpt-6.3-astra',
      provider: 'openai',
      baseUrl: 'https://astra-primary.example.test/v1',
      apiKey: 'sk-astra-primary',
      apiFormat: 'openai',
      isEnabled: true,
    })

    let turn = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        capturedRequests.push({ url, headers, body })

        turn += 1
        if (turn === 1) {
          return sseResponse([
            {
              id: 'chatcmpl-1',
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_read_img',
                        type: 'function',
                        function: {
                          name: 'read_file',
                          arguments: JSON.stringify({ path: path.join(workspaceDir, 'sample.png'), mode: 'vision' }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: 'chatcmpl-1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
          ])
        }

        return sseResponse([
          {
            id: 'chatcmpl-2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: '看到了图片' }, finish_reason: null }],
          },
          {
            id: 'chatcmpl-2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          },
        ])
      }),
    )

    const res = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        sessionId: 'uuid-vision-session',
        message: '请用 read_file 查看 sample.png',
        model: record.id,
        workspacePaths: [workspaceDir],
        securityMode: 'full-access',
        stream: true,
      },
    })

    expect(res.statusCode).toBe(200)
    expect(capturedRequests).toHaveLength(2)

    // Both upstream requests use the real modelId, never the DB record UUID
    expect(capturedRequests[0].body.model).toBe('gpt-6.3-astra')
    expect(capturedRequests[1].body.model).toBe('gpt-6.3-astra')

    // System prompt identifies the real modelId rather than leaking the record UUID
    const firstMessages = capturedRequests[0].body.messages as Array<{ role: string; content: unknown }>
    const systemText = firstMessages
      .filter((m) => m.role === 'system')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')
    expect(systemText).toContain('gpt-6.3-astra')
    expect(systemText).not.toContain(record.id)

    // Second request includes real image pixels from read_file instead of a vision=false error
    const secondWire = JSON.stringify(capturedRequests[1].body.messages)
    expect(secondWire).not.toContain('视觉读取不可用')
    expect(secondWire).not.toContain(record.id)
    expect(secondWire).toMatch(/image_url|data:image\/png;base64/)
  })

  it('uses discovered limits, image support and tool availability in the actual chat request without fetching the catalog per turn', async () => {
    // Exercise the desktop workspace binding; authenticated hosts use a tenant scratch directory instead.
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', directory)
    vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(directory, 'bindings.json'))
    const record = await new ModelsStore().createModel({ tenantId: 'default', modelId: 'deepseek-flash',
      provider: 'custom', baseUrl: 'https://catalog.example.test/company/v1', apiKey: 'sk-catalog-test',
      apiFormat: 'openai', isEnabled: true })
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: record.modelId,
        input_modalities: ['text', 'image'], context_window: 128_000, max_output_tokens: 8192, tool_calling: false }] })
      capturedRequests.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
      return sseResponse([
        { id: 'chatcmpl-catalog', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
        { id: 'chatcmpl-catalog', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ])
    })
    vi.stubGlobal('fetch', fetch)
    expect((await refreshCatalogCapabilities(record)).status).toBe('updated')
    const response = await app.inject({ method: 'POST', url: '/chat', payload: {
      model: record.id, sessionId: 'catalog-session', workspacePaths: [workspaceDir], stream: true,
      message: '请读图', attachments: [{ name: 'sample.png', type: 'image/png', displayName: 'sample.png' }],
    } })
    expect(response.statusCode).toBe(200)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].body).toMatchObject({ model: record.modelId, max_tokens: 8192 })
    expect(capturedRequests[0].body.tools).toBeUndefined()
    expect(JSON.stringify(capturedRequests[0].body.messages)).toContain(`data:image/png;base64,${tinyPng.toString('base64')}`)
  })

  it('preserves exact connection binding by UUID while resolving thinking family from real modelId', async () => {
    const modelsStore = new ModelsStore()
    await modelsStore.createModel({
      tenantId: 'default',
      modelId: 'qwen3-max',
      provider: 'custom',
      baseUrl: 'https://qwen-first.example.test/v1',
      apiKey: 'sk-qwen-first',
      apiFormat: 'openai',
      isEnabled: true,
    })
    const second = await modelsStore.createModel({
      tenantId: 'default',
      modelId: 'qwen3-max',
      provider: 'openai',
      baseUrl: 'https://qwen-second.example.test/v1',
      apiKey: 'sk-qwen-second',
      apiFormat: 'openai',
      isEnabled: true,
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        capturedRequests.push({ url, headers, body })
        return sseResponse([
          {
            id: 'chatcmpl-qwen',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
          },
          {
            id: 'chatcmpl-qwen',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          },
        ])
      }),
    )

    const res = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        sessionId: 'uuid-thinking-session',
        message: '你好',
        model: second.id,
        thinkingMode: true,
        workspacePath: workspaceDir,
        securityMode: 'full-access',
        stream: true,
      },
    })

    expect(res.statusCode).toBe(200)
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].url).toContain('https://qwen-second.example.test/v1')
    expect(capturedRequests[0].headers.get('authorization')).toBe('Bearer sk-qwen-second')
    expect(capturedRequests[0].body.model).toBe('qwen3-max')
    expect(capturedRequests[0].body.enable_thinking).toBe(true)
  })
})
