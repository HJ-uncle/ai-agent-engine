import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = 'ae'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})

import * as database from '../../../../storage/sqlite/db.js'
import { ModelGatewayStore } from '../../../../storage/models/model-gateways.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { messagesRoutes } from '../messages.js'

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

describe('messages route resolves gateway model UUID to real modelId', () => {
  let directory: string
  let app: FastifyInstance
  let capturedRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }>

  beforeEach(async () => {
    await database.closeDb()
    fs.mkdirSync('.e2e-tmp', { recursive: true })
    directory = fs.mkdtempSync(path.resolve('.e2e-tmp/messages-gw-uuid-'))

    for (const [name, value] of Object.entries({
      DATA_DIR: path.join(directory, 'agent.db'),
      AETHER_ASSOCIATED_DB: path.join(directory, 'agent.db'),
      AETHER_SQLITE_SCHEMA: 'full',
      WORKSPACE_ROOT: path.join(directory, 'workspace'),
      MEMORY_DB_PATH: path.join(directory, 'memory.db'),
      AETHER_GLOBAL_DIR: path.join(directory, 'global'),
      SKILLS_ROOT: path.join(directory, 'skills'),
      HISTORY_BACKEND: 'sqlite',
      ENABLE_LONG_TERM_MEMORY: 'false',
      OSM_MODE: 'off',
      LOG_LEVEL: 'silent',
      QA_LOG_ENABLED: 'false',
      LLM_FALLBACK_MODEL: '',
      LLM_SUMMARIZE_MODEL: '',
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
    await app.register(messagesRoutes)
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
      !path.basename(directory).startsWith('messages-gw-uuid-')
    ) {
      throw new Error('Unsafe fixture cleanup')
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  })

  it('regenerate uses gateway real modelId in system prompt and upstream request instead of gateway UUID', async () => {
    const gatewayStore = new ModelGatewayStore()
    const imported = await gatewayStore.importGateways('default', [
      {
        gateway: {
          key: 'gw-test',
          name: 'Test Gateway',
          apiFormat: 'openai',
          baseUrl: 'https://gateway-astra.example.test/v1',
          auth: { type: 'bearer' },
          models: [{ modelId: 'gpt-6.3-astra', displayName: 'Astra GW' }],
        },
        secrets: { apiKey: 'sk-gateway-astra' },
        plaintextApiKey: true,
      },
    ])
    const gwModel = imported.models[0]
    expect(gwModel.id).not.toBe('gpt-6.3-astra')

    vi.stubEnv('LLM_PRIMARY_MODEL', gwModel.id)

    const sessionId = 'messages-gw-uuid-session'
    const history = createConversationHistory()
    await history.append(
      { id: 'msg-user-1', role: 'user', content: '请介绍一下你自己', conversationId: 'turn-1' } as any,
      { tenantId: 'default', sessionId },
    )
    await history.append(
      { id: 'msg-asst-1', role: 'assistant', content: '旧回复', conversationId: 'turn-1' } as any,
      { tenantId: 'default', sessionId },
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        capturedRequests.push({ url, headers, body })
        return sseResponse([
          {
            id: 'chatcmpl-gw-regen',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: '重新生成的回复' }, finish_reason: null }],
          },
          {
            id: 'chatcmpl-gw-regen',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          },
        ])
      }),
    )

    const res = await app.inject({
      method: 'POST',
      url: '/messages/msg-asst-1/regenerate',
      payload: {},
    })

    expect(res.statusCode, res.body).toBe(200)
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].url).toContain('https://gateway-astra.example.test/v1')
    expect(capturedRequests[0].headers.get('authorization')).toBe('Bearer sk-gateway-astra')
    expect(capturedRequests[0].body.model).toBe('gpt-6.3-astra')

    const messages = capturedRequests[0].body.messages as Array<{ role: string; content: unknown }>
    const systemText = messages
      .filter((m) => m.role === 'system')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')
    expect(systemText).toContain('gpt-6.3-astra')
    expect(systemText).not.toContain(gwModel.id)
  })
})
