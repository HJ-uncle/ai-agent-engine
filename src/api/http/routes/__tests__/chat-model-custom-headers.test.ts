import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { OpenAIAdapter } from '../../../../core/llm-adapter/openai.js'
import { AnthropicAdapter } from '../../../../core/llm-adapter/anthropic.js'
import { resolveImageHeaders } from '../../../../core/image-generation/request-headers.js'
import { encryptImageHeaders, storedImageHeaders } from '../../../../storage/models/credential-view.js'

describe('chat model custom headers & headers-only auth', () => {
  const servers: Array<ReturnType<typeof createServer>> = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve()))))
  })

  function startEchoServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    return new Promise((resolve, reject) => {
      const server = createServer(handler)
      servers.push(server)
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') return reject(new Error('invalid address'))
        resolve(`http://127.0.0.1:${addr.port}`)
      })
    })
  }

  it('allows chat models to configure headers-only auth via resolveImageHeaders', () => {
    const resolved = resolveImageHeaders(
      { modelId: 'gpt-6.2-sol', modelKind: 'chat', baseUrl: 'https://aigw.netease.com/v1' },
      '',
      { 'x-aigw-app': '_dm_prod_test', 'x-access-token': 'jwt-token', 'x-auth-user': 'u@example.com' }
    )
    expect(resolved).toEqual({
      'x-aigw-app': '_dm_prod_test',
      'x-access-token': 'jwt-token',
      'x-auth-user': 'u@example.com',
    })
    const encrypted = encryptImageHeaders('https://aigw.netease.com/v1', resolved)
    const decrypted = storedImageHeaders({
      id: 'm1',
      tenantId: 'default',
      provider: 'custom',
      modelId: 'gpt-6.2-sol',
      modelKind: 'chat',
      baseUrl: 'https://aigw.netease.com/v1',
      isEnabled: true,
      createdAt: 0,
      updatedAt: 0,
    }, encrypted)
    expect(decrypted).toEqual(resolved)
  })

  it('OpenAIAdapter omits Authorization header and sends custom headers when apiKey is empty', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {}
    const baseUrl = await startEchoServer((req, res) => {
      seenHeaders = { ...req.headers }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })

    const adapter = new OpenAIAdapter('gpt-6.2-sol', '', `${baseUrl}/v1`, false, {
      'x-aigw-app': '_dm_prod_test',
      'x-access-token': 'jwt-token',
      'x-auth-user': 'u@example.com',
      'x-group-id': 'group-1',
    })
    const result = await adapter.complete([{ role: 'user', content: 'hi' }])
    expect(result.content).toBe('ok')
    expect(seenHeaders['authorization']).toBeUndefined()
    expect(seenHeaders['x-aigw-app']).toBe('_dm_prod_test')
    expect(seenHeaders['x-access-token']).toBe('jwt-token')
    expect(seenHeaders['x-auth-user']).toBe('u@example.com')
    expect(seenHeaders['x-group-id']).toBe('group-1')
  })

  it('AnthropicAdapter omits X-API-Key and Authorization when apiKey is empty and custom headers are set', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {}
    const baseUrl = await startEchoServer((req, res) => {
      seenHeaders = { ...req.headers }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'msg-test',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-sonnet-20241022',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }))
    })

    const adapter = new AnthropicAdapter('claude-3-5-sonnet-20241022', '', baseUrl, {
      'x-aigw-app': '_dm_prod_test',
      'x-access-token': 'jwt-token',
    })
    const result = await adapter.complete([{ role: 'user', content: 'hi' }])
    expect(result.content).toBe('ok')
    expect(seenHeaders['x-api-key']).toBeUndefined()
    expect(seenHeaders['authorization']).toBeUndefined()
    expect(seenHeaders['x-aigw-app']).toBe('_dm_prod_test')
    expect(seenHeaders['x-access-token']).toBe('jwt-token')
  })
})
