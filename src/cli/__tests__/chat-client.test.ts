import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliChatClient, pendingFromPayload } from '../chat-client.js'

const connection = {
  rootUrl: 'http://engine.test',
  apiUrl: 'http://engine.test/api/v1',
  headers: {},
  async close() {},
}

function sseResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function brokenSseResponse(prefix: string): Response {
  let pulled = false
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!pulled) {
        pulled = true
        controller.enqueue(new TextEncoder().encode(prefix))
        return
      }
      controller.error(new Error('socket reset'))
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function client(): CliChatClient {
  return new CliChatClient({
    connection,
    sessionId: 'cli-session',
    tenantId: 'default',
    model: 'model-1',
    cwd: 'D:/workspace',
    profile: 'code',
    noTools: false,
    showThinking: false,
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('CLI chat client', () => {
  it('normalizes legacy and modern pending envelopes into a resumable response', () => {
    expect(pendingFromPayload({ ask_user: { toolCallId: 'ask-1', question: '继续吗？' } }, 'run-1')).toMatchObject({
      requestId: 'ask-1', toolCallId: 'ask-1', name: 'ask_user', kind: 'ask', question: '继续吗？', runId: 'run-1',
    })
    expect(pendingFromPayload({ permissionRequest: {
      requestId: 'request-1', toolName: 'execute_cmd', args: { toolCallId: 'tool-1' }, description: '确认命令',
    } }, 'run-2')).toMatchObject({
      requestId: 'request-1', toolCallId: 'tool-1', name: 'execute_cmd', kind: 'permission', question: '确认命令', runId: 'run-2',
    })
  })

  it('recovers a broken SSE connection without resending the user message', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/chat')) {
        return brokenSseResponse('id: 1\ndata: {"run":{"runId":"run-1","status":"running"}}\n\n')
      }
      if (url.includes('/chat/stream')) {
        expect(new URL(url).searchParams.get('lastEventId')).toBe('1')
        return sseResponse('id: 2\ndata: {"content":"恢复成功"}\n\nid: 3\ndata: {"run":{"runId":"run-1","status":"succeeded"}}\n\nevent: done\ndata: [DONE]\n\n')
      }
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const frames: Array<{ payload: Record<string, unknown> }> = []
    const result = await client().turn('不要重复发送', undefined, frame => { frames.push(frame) })

    expect(result).toMatchObject({ text: '恢复成功', runId: 'run-1', status: 'succeeded' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/chat'))).toHaveLength(1)
    expect(frames.map(frame => frame.payload.content)).toContain('恢复成功')
  })

  it('uses a snapshot when the server no longer retains the SSE cursor', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/chat')) {
        return brokenSseResponse('id: 1\ndata: {"run":{"runId":"run-2","status":"running"}}\n\n')
      }
      if (url.includes('/chat/stream')) {
        return new Response(JSON.stringify({ code: 40902, message: 'snapshot_required' }), { status: 409, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/chat/snapshot')) {
        return new Response(JSON.stringify({ code: 200, data: {
          eventId: '4', finished: true,
          projection: [{ run: { runId: 'run-2', status: 'succeeded' } }, { content: '快照结果' }],
          history: [],
        } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await client().turn('快照恢复')

    expect(result).toMatchObject({ text: '快照结果', runId: 'run-2', status: 'succeeded' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('can omit model so the running engine resolves a model configured later', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (!url.endsWith('/chat')) throw new Error(`unexpected request: ${url}`)
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(body).not.toHaveProperty('model')
      return sseResponse('data: {"content":"ok"}\n\ndata: {"run":{"runId":"run-late-model","status":"succeeded"}}\n\nevent: done\ndata: [DONE]\n\n')
    })
    vi.stubGlobal('fetch', fetchMock)

    const lateModelClient = new CliChatClient({
      connection, sessionId: 'cli-session', tenantId: 'default', cwd: 'D:/workspace',
      profile: 'code', noTools: false, showThinking: false,
    })
    await expect(lateModelClient.turn('启动后再配置模型')).resolves.toMatchObject({ status: 'succeeded', text: 'ok' })
  })
})
