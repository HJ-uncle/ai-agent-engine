/** Actual chat route + model resolution + Anthropic SDK; fetch is wholly synthetic. */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { chatRoutes } from '../chat.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'd3'.repeat(32) })
let directory: string, app: FastifyInstance, db: ReturnType<typeof database.getDb>
let requests: Record<string, unknown>[]
const endpoint = 'https://fixture.aliyuncs.invalid/apps/anthropic'
beforeEach(async () => {
  await database.closeDb()
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  directory = fs.mkdtempSync(path.resolve('.e2e-tmp/chat-thinking-family-'))
  for (const [name, value] of Object.entries({ DATA_DIR: path.join(directory, 'fixture.db'), WORKSPACE_ROOT: directory,
    MEMORY_DB_PATH: path.join(directory, 'memory.db'), AETHER_GLOBAL_DIR: path.join(directory, 'global'), SKILLS_ROOT: path.join(directory, 'skills'),
    ENABLE_LONG_TERM_MEMORY: 'false', OSM_MODE: 'off', LOG_LEVEL: 'silent', QA_LOG_ENABLED: 'false',
    LLM_FALLBACK_MODEL: '', LLM_SUMMARIZE_MODEL: '', HISTORY_BACKEND: 'jsonl' })) vi.stubEnv(name, value)
  // Use the same isolated client for migrations and the HTTP routes.
  vi.stubEnv('AETHER_ASSOCIATED_DB', path.join(directory, 'fixture.db'))
  await database.initDb()
  db = database.getDb()
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (_input, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    requests.push(body)
    const message = { id: 'synthetic-reply', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 2 } }
    if (!body.stream) return new Response(JSON.stringify(message), { headers: { 'content-type': 'application/json' } })
    const events = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Hello.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }))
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
  expect(db.closed).toBe(true)
  await (await import('../../../../storage/memory/db.js')).closeMemoryDb()
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  if (path.dirname(directory) !== path.resolve('.e2e-tmp') || !path.basename(directory).startsWith('chat-thinking-family-')) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})

it('sends the bound developer role in the upstream system message on first and later turns', async () => {
  const model = 'developer-role-fixture'
  const defaultIdentity = 'FIXTURE_TENANT_DEFAULT_IDENTITY'
  const developerIdentity = 'Aether 的 Aether Code'
  await new ModelsStore().createModel({ tenantId: 'default', provider: 'anthropic', modelId: model,
    apiKey: 'synthetic-fixture-key', baseUrl: endpoint, isEnabled: true,
    capabilities: { thinking: false, contextWindow: 128000 } })
  const { tenantConfigStore } = await import('../../../../storage/sqlite/tenant-config.js')
  await tenantConfigStore.set('default', 'default_identity', defaultIdentity)

  const send = async (sessionId: string, message: string, agentId?: string) => {
    const start = requests.length
    const response = await app.inject({ method: 'POST', url: '/chat',
      headers: { 'x-aether-tool-profile': 'general', 'x-aether-run-lifetime': 'durable' },
      payload: { sessionId, message, agentId, model, workspacePaths: [directory],
        memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [] } })
    expect(response.statusCode).toBe(200)
    expect(response.body.includes('Hello.'), 'synthetic upstream reply').toBe(true)
    const system = requests.slice(start).find(request => request.stream === true && request.model === model)?.system
    return typeof system === 'string' ? system : Array.isArray(system)
      ? (system as Array<{ text?: string }>).map(block => block.text ?? '').join('\n') : ''
  }

  const developerSections = ['自主工作', '工程判断与关联影响', '持续推进', '验证与交付']
  const developerGuidance = ['只读取证，不改文件', '小问题直接解决', '主要调用方', '拒绝与失败恢复', '停止扩查', '工具被拒绝，不换入口绕过', '命令已启动不等于执行结束', '一并修复并验证', '继续独立工作', '不混入无关优化']
  const ordinary = await send('ordinary-role', '你是谁？')
  expect(ordinary.includes(defaultIdentity), 'tenant default identity').toBe(true)
  expect(ordinary.includes(developerIdentity), 'developer identity absent from the default session').toBe(false)
  for (const section of developerSections) {
    expect(ordinary.includes(section), `default session: no developer section ${section}`).toBe(false)
  }
  const first = await send('developer-role', '你是谁？', 'builtin:developer')
  const continued = await send('developer-role', '你可以做什么？')
  for (const [turn, prompt] of [['first', first], ['continued', continued]]) {
    expect(prompt.includes(developerIdentity), `${turn}: bound developer identity`).toBe(true)
    expect(prompt.includes(defaultIdentity), `${turn}: no conflicting default identity`).toBe(false)
    for (const capability of ['读代码', '查问题', '改功能', '审查', '验证']) {
      expect(prompt.includes(capability), `${turn}: developer capability ${capability}`).toBe(true)
    }
    for (const guidance of [...developerSections, ...developerGuidance]) {
      expect(prompt.includes(guidance), `${turn}: developer guidance ${guidance}`).toBe(true)
    }
  }
})

describe('chat thinking family on an Aliyun Anthropic endpoint', () => {
  it.each([
    { model: 'deepseek-v4.1-flash-1017', provider: 'deepseek', thinkingMode: 'low' as const, expected: { output_config: { effort: 'low' } } },
    { model: 'deepseek-v4.1-flash-1017', provider: 'anthropic', thinkingMode: 'low' as const, expected: { output_config: { effort: 'low' } } },
    { model: 'private-deployment', provider: 'deepseek', thinkingMode: 'low' as const, expected: { output_config: { effort: 'low' } } },
    { model: 'qwen3.8-flash', provider: 'qwen', thinkingMode: 'low' as const, expected: { enable_thinking: true } },
    { model: 'private-deployment', provider: 'custom', thinkingMode: 'low' as const, expected: { enable_thinking: true } },
    { model: 'deepseek-v4.1-flash-1017', provider: 'deepseek', thinkingMode: false as const, expected: { thinking: { type: 'disabled' } } },
  ])('sends the selected $model/$provider/$thinkingMode contract at the actual adapter boundary', async ({ model, provider, thinkingMode, expected }) => {
    await new ModelsStore().createModel({ tenantId: 'default', provider, modelId: model, apiKey: 'synthetic-fixture-key',
      baseUrl: endpoint, isEnabled: true, capabilities: { thinking: true, contextWindow: 128000 } })
    const response = await app.inject({ method: 'POST', url: '/chat',
      headers: { 'x-aether-tool-profile': 'code', 'x-aether-run-lifetime': 'durable' },
      payload: { sessionId: 'thinking-family-session', message: 'Hello.', model, thinkingMode,
        workspacePaths: [directory], memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [] } })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.body).toContain('Hello.')
    const rootRequest = requests.find(request => request.stream === true && request.model === model)
    expect(rootRequest).toBeDefined()
    const thinking = Object.fromEntries(Object.entries(rootRequest!).filter(([key]) => ['thinking', 'enable_thinking', 'reasoning_effort', 'output_config'].includes(key)))
    expect(thinking).toEqual(expected)
  })

  it('omits reasoning effort and max_output_tokens on Responses requests when the resolved model does not support thinking', async () => {
    const responsesRequests: Record<string, unknown>[] = []
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        responsesRequests.push(body)
        const frames = [
          { type: 'response.output_text.delta', delta: 'Hi.' },
          { type: 'response.completed', response: { model: body.model, status: 'completed', output: [], output_text: 'Hi.', usage: { input_tokens: 10, output_tokens: 2 } } },
        ]
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    try {
      await new ModelsStore().createModel({
        tenantId: 'default',
        provider: 'openai',
        modelId: 'claude-fable-5-2-hc-yd',
        apiKey: 'synthetic-fixture-key',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiFormat: 'openai-responses',
        isEnabled: true,
        capabilities: { thinking: false, contextWindow: 268000 },
      })
      const response = await app.inject({
        method: 'POST',
        url: '/chat',
        headers: { 'x-aether-tool-profile': 'code', 'x-aether-run-lifetime': 'durable' },
        payload: {
          sessionId: 'responses-no-thinking-session',
          message: 'Hello.',
          model: 'claude-fable-5-2-hc-yd',
          thinkingMode: 'low',
          workspacePaths: [directory],
          memoryScope: 'off',
          skills: [],
          mcpServers: [],
          knowledgeBases: [],
        },
      })
      expect(response.statusCode, response.body).toBe(200)
      expect(response.body).toContain('Hi.')
      const rootRequest = responsesRequests.find(request => request.stream === true && request.model === 'claude-fable-5-2-hc-yd')
      expect(rootRequest).toBeDefined()
      expect(rootRequest).not.toHaveProperty('reasoning')
      expect(rootRequest).not.toHaveProperty('max_output_tokens')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each([
    { thinkingMode: undefined, expectedEffort: 'low' },
    { thinkingMode: 'xhigh', expectedEffort: 'xhigh' },
  ])('forwards model parameters and effective effort $expectedEffort on /chat', async ({ thinkingMode, expectedEffort }) => {
    const responsesRequests: Record<string, unknown>[] = []
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        responsesRequests.push(body)
        const frames = [
          { type: 'response.output_text.delta', delta: 'Configured.' },
          { type: 'response.completed', response: { model: body.model, status: 'completed', output: [], output_text: 'Configured.', usage: { input_tokens: 12, output_tokens: 3 } } },
        ]
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    try {
      await new ModelsStore().createModel({
        tenantId: 'default',
        provider: 'openai',
        modelId: 'claude-custom-responses',
        apiKey: 'synthetic-fixture-key',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiFormat: 'openai-responses',
        isEnabled: true,
        capabilities: {
          thinking: true,
          toolCalling: false,
          contextWindow: 200_000,
          maxOutputTokens: 128_000,
          defaultTemperature: 0.35,
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: ['low', 'xhigh'],
          extraParams: { top_p: 0.88 },
        },
      })
      const response = await app.inject({
        method: 'POST',
        url: '/chat',
        headers: { 'x-aether-tool-profile': 'code', 'x-aether-run-lifetime': 'durable' },
        payload: {
          sessionId: 'responses-configured-params-session',
          thinkingMode,
          message: 'Hello.',
          model: 'claude-custom-responses',
          workspacePaths: [directory],
          memoryScope: 'off',
          skills: [],
          mcpServers: [],
          knowledgeBases: [],
        },
      })
      expect(response.statusCode, response.body).toBe(200)
      expect(response.body).toContain('Configured.')
      const rootRequest = responsesRequests.find(request => request.stream === true && request.model === 'claude-custom-responses')
      expect(rootRequest).toBeDefined()
      expect(rootRequest).toMatchObject({
        max_output_tokens: 128_000,
        temperature: 0.35,
        reasoning: { effort: expectedEffort },
        top_p: 0.88,
      })
      expect(rootRequest).not.toHaveProperty('tools')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
