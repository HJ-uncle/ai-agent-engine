import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandJobManager } from '../../../core/command-jobs/index.js'
import type { CommandJobSnapshot, CommandOutputDeltaEvent } from '../../../core/command-jobs/types.js'
import { emitAgentLifecycleEvent } from '../../../core/runtime-events.js'
import { McpElicitationBroker } from '../../../tools/mcp/elicitation-broker.js'
import { McpSessionPool } from '../../../tools/mcp/session-pool.js'
import {
  LocalRpcServer,
  NdjsonDecoder,
  NdjsonFrameTooLargeError,
  RPC_CAPABILITIES,
  RPC_ERROR_CODES,
  RPC_PROTOCOL_VERSION,
  encodeNdjsonFrame,
  resolveLocalRpcConfigFromEnv,
} from '../index.js'

function createPipePath(label: string): string {
  const id = randomUUID()
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\aether-rpc-${label}-${id}`
  }
  return path.join(os.tmpdir(), `aether-rpc-${label}-${id}.sock`)
}

interface TestRpcClient {
  socket: net.Socket
  closed: Promise<void>
  sendRaw(buf: Buffer | string): void
  call<T = unknown>(method: string, params?: unknown, id?: string | number): Promise<T>
  sendRequestRaw(method: string, params?: unknown, id?: string | number): Promise<Record<string, unknown>>
  waitForNotification(
    method: string,
    predicate?: (params: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>
  notifications: Array<{ method: string; params: Record<string, unknown> }>
  close(): Promise<void>
}

async function connectRpcClient(pipePath: string): Promise<TestRpcClient> {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(pipePath)
    const onError = (err: Error): void => {
      s.off('connect', onConnect)
      reject(err)
    }
    const onConnect = (): void => {
      s.off('error', onError)
      resolve(s)
    }
    s.once('error', onError)
    s.once('connect', onConnect)
  })

  let nextId = 1
  const pending = new Map<
    string | number,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
  >()
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = []
  const notificationWaiters: Array<{
    method: string
    predicate?: (params: Record<string, unknown>) => boolean
    resolve: (params: Record<string, unknown>) => void
  }> = []

  const closed = new Promise<void>(resolve => {
    socket.once('close', () => {
      for (const [, waiter] of pending) {
        waiter.reject(new Error('RPC socket closed'))
      }
      pending.clear()
      resolve()
    })
  })

  const decoder = new NdjsonDecoder({
    onFrame: raw => {
      const msg = JSON.parse(raw) as Record<string, unknown>
      if (typeof msg.method === 'string' && !Object.prototype.hasOwnProperty.call(msg, 'id')) {
        const params = (msg.params ?? {}) as Record<string, unknown>
        const waiterIdx = notificationWaiters.findIndex(
          w => w.method === msg.method && (!w.predicate || w.predicate(params)),
        )
        if (waiterIdx >= 0) {
          const [waiter] = notificationWaiters.splice(waiterIdx, 1)
          waiter!.resolve(params)
        } else {
          notifications.push({ method: msg.method, params })
        }
        return
      }

      const id = msg.id as string | number | null
      if (id !== null && id !== undefined && pending.has(id)) {
        const entry = pending.get(id)!
        pending.delete(id)
        entry.resolve(msg)
      } else if (id === null && pending.has('__null__')) {
        const entry = pending.get('__null__')!
        pending.delete('__null__')
        entry.resolve(msg)
      }
    },
  })

  socket.on('data', (chunk: Buffer) => decoder.push(chunk))
  socket.on('error', () => {
    // Expected during forced server disconnect tests.
  })

  const sendRequestRaw = (
    method: string,
    params?: unknown,
    explicitId?: string | number,
  ): Promise<Record<string, unknown>> => {
    const id = explicitId ?? nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.write(
        encodeNdjsonFrame({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      )
    })
  }

  const call = async <T = unknown>(
    method: string,
    params?: unknown,
    explicitId?: string | number,
  ): Promise<T> => {
    const resp = await sendRequestRaw(method, params, explicitId)
    if (resp.error) {
      const errObj = resp.error as { code: number; message: string; data?: unknown }
      const err = new Error(errObj.message) as Error & { code: number; data?: unknown }
      err.code = errObj.code
      err.data = errObj.data
      throw err
    }
    return resp.result as T
  }

  const waitForNotification = (
    method: string,
    predicate?: (params: Record<string, unknown>) => boolean,
    timeoutMs = 3000,
  ): Promise<Record<string, unknown>> => {
    const existingIdx = notifications.findIndex(
      item => item.method === method && (!predicate || predicate(item.params)),
    )
    if (existingIdx >= 0) {
      const [found] = notifications.splice(existingIdx, 1)
      return Promise.resolve(found!.params)
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = notificationWaiters.findIndex(w => w === waiter)
        if (idx >= 0) notificationWaiters.splice(idx, 1)
        reject(new Error(`Timed out waiting for notification "${method}"`))
      }, timeoutMs)
      const waiter = {
        method,
        predicate,
        resolve: (params: Record<string, unknown>) => {
          clearTimeout(timer)
          resolve(params)
        },
      }
      notificationWaiters.push(waiter)
    })
  }

  return {
    socket,
    closed,
    sendRaw: buf => {
      socket.write(buf)
    },
    call,
    sendRequestRaw,
    waitForNotification,
    notifications,
    close: async () => {
      if (!socket.destroyed) {
        socket.end()
        socket.destroy()
      }
      await closed
    },
  }
}

function createFakeCommandJobs() {
  type SubRecord = {
    listener: (event: CommandOutputDeltaEvent) => void
    onComplete?: (job: CommandJobSnapshot) => void
    unsubscribed: boolean
  }

  const subscribers = new Map<string, Set<SubRecord>>()
  const stdinCalls: Array<{ jobId: string; data: string; closeStdin?: boolean; sessionId?: string }> = []
  const resizeCalls: Array<{ jobId: string; cols: number; rows: number }> = []
  const cancelCalls: Array<{ jobId: string; reason?: string; sessionId?: string }> = []
  let subscribeCount = 0
  let unsubscribeCount = 0

  const jobs = new Map<string, CommandJobSnapshot>([
    [
      'job-live-1',
      {
        jobId: 'job-live-1',
        sessionId: 'sess-cmd-1',
        toolCallId: 'tc-cmd-1',
        command: 'node interactive.js',
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
        status: 'running',
        startedAt: Date.now(),
        updatedAt: Date.now(),
        exitCode: null,
        signal: null,
        pty: true,
        cols: 120,
        rows: 30,
      } as unknown as CommandJobSnapshot,
    ],
  ])

  const manager = {
    async listActiveForTenant(): Promise<CommandJobSnapshot[]> {
      return [...jobs.values()]
    },
    async writeStdin(
      scope: { sessionId: string },
      jobId: string,
      input: string,
      options?: { closeStdin?: boolean },
    ) {
      stdinCalls.push({
        jobId,
        data: input,
        closeStdin: options?.closeStdin,
        sessionId: scope.sessionId,
      })
      return {
        job: jobs.get(jobId) ?? null,
        bytesWritten: Buffer.byteLength(input, 'utf8'),
        stdinClosed: Boolean(options?.closeStdin),
      }
    },
    async resize(jobId: string, cols: number, rows: number) {
      resizeCalls.push({ jobId, cols, rows })
      return jobs.get(jobId) ?? null
    },
    async cancel(scope: { sessionId: string }, jobId: string, reason?: string) {
      cancelCalls.push({ jobId, reason, sessionId: scope.sessionId })
      const job = jobs.get(jobId)
      if (!job) return null
      const updated = { ...job, status: 'cancelled' as const, exitCode: 130 }
      jobs.set(jobId, updated)
      return updated
    },
    subscribeOutput(
      jobId: string,
      listener: (event: CommandOutputDeltaEvent) => void,
      _scope?: unknown,
      options?: { onComplete?: (job: CommandJobSnapshot) => void },
    ) {
      if (!jobs.has(jobId)) {
        throw new Error(`Command job not found: ${jobId}`)
      }
      subscribeCount++
      let set = subscribers.get(jobId)
      if (!set) {
        set = new Set()
        subscribers.set(jobId, set)
      }
      const record: SubRecord = {
        listener,
        onComplete: options?.onComplete,
        unsubscribed: false,
      }
      set.add(record)
      return () => {
        if (!record.unsubscribed) {
          record.unsubscribed = true
          unsubscribeCount++
          set?.delete(record)
        }
      }
    },
  } as unknown as CommandJobManager

  return {
    manager,
    stdinCalls,
    resizeCalls,
    cancelCalls,
    get subscribeCount() {
      return subscribeCount
    },
    get unsubscribeCount() {
      return unsubscribeCount
    },
    emitDelta(jobId: string, event: CommandOutputDeltaEvent) {
      for (const sub of subscribers.get(jobId) ?? []) {
        sub.listener(event)
      }
    },
    emitComplete(jobId: string, exitCode: number) {
      const job = jobs.get(jobId)!
      const finalJob: CommandJobSnapshot = {
        ...job,
        status: exitCode === 0 ? 'succeeded' : 'failed',
        exitCode,
      }
      jobs.set(jobId, finalJob)
      for (const sub of subscribers.get(jobId) ?? []) {
        sub.onComplete?.(finalJob)
      }
    },
  }
}

describe('LocalRpcServer (JSON-RPC 2.0 over Named Pipe / UDS)', () => {
  const token = 'test-rpc-secret-token-' + randomUUID()
  const instanceToken = 'test-instance-token-xyz'
  const instanceId = 'eng-test-instance-01'

  let fastify: FastifyInstance
  let rpcServer: LocalRpcServer | null = null
  let pipePath: string
  let elicitationBroker: McpElicitationBroker
  let sessionPool: McpSessionPool
  let fakeJobs: ReturnType<typeof createFakeCommandJobs>
  let cancelPayloads: Array<Record<string, unknown>>

  beforeEach(async () => {
    pipePath = createPipePath('suite')
    elicitationBroker = new McpElicitationBroker(5_000)
    sessionPool = new McpSessionPool({ elicitationBroker })
    fakeJobs = createFakeCommandJobs()
    cancelPayloads = []

    fastify = Fastify({ logger: false })
    fastify.get('/api/v1/echo', async req => ({
      method: 'GET',
      query: req.query,
      tokenHeader: req.headers['x-aether-instance-token'] ?? null,
      customHeader: req.headers['x-custom-rpc'] ?? null,
    }))
    fastify.post('/api/v1/echo', async req => {
      const body = req.body as Record<string, unknown>
      const delayMs = typeof body?.delayMs === 'number' ? body.delayMs : 0
      if (delayMs > 0) {
        await new Promise(r => setTimeout(r, delayMs))
      }
      return {
        method: 'POST',
        received: body,
        tokenHeader: req.headers['x-aether-instance-token'] ?? null,
      }
    })
    fastify.get('/api/v1/text', async (_req, reply) => {
      reply.header('content-type', 'text/plain; charset=utf-8')
      return '你好，Aether 本地控制面！'
    })
    fastify.get('/api/v1/binary', async (_req, reply) => {
      reply.header('content-type', 'application/octet-stream')
      return Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x41, 0x45])
    })
    fastify.post('/api/v1/chat/cancel', async req => {
      const body = (req.body ?? {}) as Record<string, unknown>
      cancelPayloads.push(body)
      return {
        ok: true,
        cancelled: true,
        ...body,
      }
    })
    await fastify.ready()
  })

  afterEach(async () => {
    if (rpcServer) {
      await rpcServer.close()
      rpcServer = null
    }
    await fastify.close()
  })

  it('resolves env config strictly according to AETHER_RPC_* flags', () => {
    expect(resolveLocalRpcConfigFromEnv({})).toBeNull()
    expect(resolveLocalRpcConfigFromEnv({ AETHER_RPC_PIPE: pipePath })).toBeNull()
    expect(resolveLocalRpcConfigFromEnv({ AETHER_RPC_TOKEN: token })).toBeNull()
    expect(
      resolveLocalRpcConfigFromEnv({
        AETHER_RPC_PIPE: pipePath,
        AETHER_RPC_TOKEN: token,
        AETHER_RPC_DISABLE: '1',
      }),
    ).toBeNull()
    expect(
      resolveLocalRpcConfigFromEnv({
        AETHER_RPC_PIPE: `  ${pipePath}  `,
        AETHER_RPC_TOKEN: ` ${token} `,
      }),
    ).toEqual({ pipePath, token })
  })

  it('handles NDJSON sticky frames, multi-byte Chinese UTF-8 split across chunks, and oversized frame rejection', () => {
    const frames: string[] = []
    const errors: Error[] = []
    const decoder = new NdjsonDecoder({
      maxFrameBytes: 256,
      onFrame: frame => frames.push(frame),
      onError: err => errors.push(err),
    })

    const msg1 = { jsonrpc: '2.0', id: 1, method: 'test', params: { text: '中文多字节字符测试🚀🌟' } }
    const msg2 = { jsonrpc: '2.0', id: 2, method: 'sticky', params: { ok: true } }
    const combined = Buffer.from(`${JSON.stringify(msg1)}\n${JSON.stringify(msg2)}\r\n`, 'utf8')

    // Split inside multi-byte UTF-8 sequences (every 2 bytes) and also combine sticky frames
    for (let i = 0; i < combined.length; i += 2) {
      decoder.push(combined.subarray(i, Math.min(i + 2, combined.length)))
    }

    expect(errors).toEqual([])
    expect(frames).toHaveLength(2)
    expect(JSON.parse(frames[0]!)).toEqual(msg1)
    expect(JSON.parse(frames[1]!)).toEqual(msg2)

    // Oversized frame without even sending newline must trigger error immediately
    decoder.push(Buffer.alloc(300, 0x61))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(NdjsonFrameTooLargeError)
  })

  it('enforces first-frame authentication: valid token, wrong token (-32001), unauthenticated method (-32001), handshake timeout (-32001), and oversized frame (-32002)', async () => {
    rpcServer = new LocalRpcServer({
      pipePath,
      token,
      fastify,
      instanceId,
      handshakeTimeoutMs: 180,
      maxFrameBytes: 512,
      elicitationBroker,
      sessionPool,
      commandJobs: fakeJobs.manager,
      getInstanceToken: () => instanceToken,
    })
    await rpcServer.start()

    // 1. Valid first-frame auth
    const goodClient = await connectRpcClient(pipePath)
    const authRes = await goodClient.call<{
      ok: boolean
      protocolVersion: number
      instanceId: string
      capabilities: string[]
    }>('rpc.authenticate', { token, role: 'control' })

    expect(authRes).toEqual({
      ok: true,
      protocolVersion: RPC_PROTOCOL_VERSION,
      instanceId,
      capabilities: [...RPC_CAPABILITIES],
    })
    expect(rpcServer.clientCount).toBe(1)

    // 2. Wrong token -> -32001 and disconnect
    const badTokenClient = await connectRpcClient(pipePath)
    const badTokenResp = await badTokenClient.sendRequestRaw('rpc.authenticate', { token: 'wrong-token' })
    expect((badTokenResp.error as { code: number }).code).toBe(RPC_ERROR_CODES.UNAUTHORIZED)
    await badTokenClient.closed

    // 3. Unauthenticated direct business method -> -32001 and disconnect
    const unauthClient = await connectRpcClient(pipePath)
    const unauthResp = await unauthClient.sendRequestRaw('engine.health', {})
    expect((unauthResp.error as { code: number }).code).toBe(RPC_ERROR_CODES.UNAUTHORIZED)
    await unauthClient.closed

    // 4. Handshake timeout -> -32001 and disconnect
    const idleClient = await connectRpcClient(pipePath)
    const receivedFrames: Array<Record<string, unknown>> = []
    const idleDecoder = new NdjsonDecoder({
      onFrame: raw => receivedFrames.push(JSON.parse(raw) as Record<string, unknown>),
    })
    idleClient.socket.on('data', (chunk: Buffer) => idleDecoder.push(chunk))
    await idleClient.closed
    expect(receivedFrames.some(f => (f.error as { code?: number } | undefined)?.code === RPC_ERROR_CODES.UNAUTHORIZED)).toBe(true)

    // 5. Oversized frame over live pipe -> -32002 and disconnect
    const bigClient = await connectRpcClient(pipePath)
    const bigFrames: Array<Record<string, unknown>> = []
    const bigDecoder = new NdjsonDecoder({
      onFrame: raw => bigFrames.push(JSON.parse(raw) as Record<string, unknown>),
    })
    bigClient.socket.on('data', (chunk: Buffer) => bigDecoder.push(chunk))
    bigClient.sendRaw(Buffer.alloc(1024, 0x78))
    await bigClient.closed
    expect(bigFrames.some(f => (f.error as { code?: number } | undefined)?.code === RPC_ERROR_CODES.FRAME_TOO_LARGE)).toBe(true)

    await goodClient.close()
  })

  it('multiplexes 30+ concurrent engine.request calls over one pipe (GET/POST/404/JSON/text/binary + sticky/split UTF-8) and blocks SSE routes (-32003)', async () => {
    rpcServer = new LocalRpcServer({
      pipePath,
      token,
      fastify,
      instanceId,
      elicitationBroker,
      sessionPool,
      commandJobs: fakeJobs.manager,
      getInstanceToken: () => instanceToken,
    })
    await rpcServer.start()

    const client = await connectRpcClient(pipePath)
    await client.call('rpc.authenticate', { token })

    // Health check
    const health = await client.call<{
      status: string
      instanceId: string
      uptime: number
      timestamp: string
      rpc: { clients: number }
    }>('engine.health', {})
    expect(health.status).toBe('ok')
    expect(health.instanceId).toBe(instanceId)
    expect(typeof health.uptime).toBe('number')
    expect(typeof health.timestamp).toBe('string')
    expect(health.rpc.clients).toBe(1)

    // Concurrent 36 requests on one connection
    const requests: Array<Promise<unknown>> = []

    // 15 GET JSON with query & custom header
    for (let i = 0; i < 15; i++) {
      requests.push(
        client
          .call<{ status: number; encoding: string; body: Record<string, unknown> }>('engine.request', {
            method: 'GET',
            path: '/api/v1/echo',
            query: { idx: i, label: `测试-${i}` },
            headers: { 'x-custom-rpc': `hdr-${i}` },
          })
          .then(res => {
            expect(res.status).toBe(200)
            expect(res.encoding).toBe('json')
            expect(res.body.method).toBe('GET')
            expect(res.body.tokenHeader).toBe(instanceToken)
            expect(res.body.customHeader).toBe(`hdr-${i}`)
            expect((res.body.query as Record<string, string>).idx).toBe(String(i))
            expect((res.body.query as Record<string, string>).label).toBe(`测试-${i}`)
          }),
      )
    }

    // 15 POST JSON with staggered delays to verify out-of-order concurrent multiplexing
    for (let i = 0; i < 15; i++) {
      requests.push(
        client
          .call<{ status: number; encoding: string; body: Record<string, unknown> }>('engine.request', {
            method: 'POST',
            path: '/api/v1/echo',
            body: { seq: i, message: `并发负载_${i}_你好世界`, delayMs: (15 - i) % 5 },
          })
          .then(res => {
            expect(res.status).toBe(200)
            expect(res.encoding).toBe('json')
            expect(res.body.tokenHeader).toBe(instanceToken)
            expect((res.body.received as Record<string, unknown>).seq).toBe(i)
            expect((res.body.received as Record<string, unknown>).message).toBe(`并发负载_${i}_你好世界`)
          }),
      )
    }

    // 2x 404 responses
    for (let i = 0; i < 2; i++) {
      requests.push(
        client
          .call<{ status: number }>('engine.request', {
            method: 'GET',
            path: `/api/v1/not-found-${i}`,
          })
          .then(res => {
            expect(res.status).toBe(404)
          }),
      )
    }

    // 2x UTF-8 text responses
    for (let i = 0; i < 2; i++) {
      requests.push(
        client
          .call<{ status: number; encoding: string; body: string }>('engine.request', {
            method: 'GET',
            path: '/api/v1/text',
          })
          .then(res => {
            expect(res.status).toBe(200)
            expect(res.encoding).toBe('text')
            expect(res.body).toBe('你好，Aether 本地控制面！')
          }),
      )
    }

    // 2x binary base64 responses
    for (let i = 0; i < 2; i++) {
      requests.push(
        client
          .call<{ status: number; encoding: string; body: string }>('engine.request', {
            method: 'GET',
            path: '/api/v1/binary',
          })
          .then(res => {
            expect(res.status).toBe(200)
            expect(res.encoding).toBe('base64')
            expect(Buffer.from(res.body, 'base64')).toEqual(
              Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x41, 0x45]),
            )
          }),
      )
    }

    await Promise.all(requests)

    // Verify SSE streaming endpoints are rejected with -32003
    const blockedCases = [
      { method: 'POST', path: '/chat' },
      { method: 'POST', path: '/api/v1/chat' },
      { method: 'GET', path: '/chat/stream' },
      { method: 'GET', path: '/api/v1/chat/stream?sessionId=s1' },
      { method: 'GET', path: '/command-jobs/job-99/stream' },
      { method: 'GET', path: '/api/v1/command-jobs/job-99/stream?offset=0' },
    ]
    for (const tc of blockedCases) {
      const resp = await client.sendRequestRaw('engine.request', tc)
      expect((resp.error as { code: number }).code).toBe(RPC_ERROR_CODES.STREAMING_ROUTE_NOT_ALLOWED)
    }

    // Verify chat.stream.cancel delegates to POST /api/v1/chat/cancel
    const cancelRes = await client.call<{ ok: boolean; cancelled: boolean; sessionId: string }>(
      'chat.stream.cancel',
      { sessionId: 'sess-cancel-1', runId: 'run-cancel-1', reason: 'user_stop' },
    )
    expect(cancelRes.ok).toBe(true)
    expect(cancelRes.cancelled).toBe(true)
    expect(cancelPayloads).toEqual([
      { sessionId: 'sess-cancel-1', runId: 'run-cancel-1', reason: 'user_stop' },
    ])

    await client.close()
  })

  it('pushes subagent.lifecycle, mcp.elicitation.request -> respond round-trip, mcp.server.event, and command.output.delta (batched) with clean teardown', async () => {
    rpcServer = new LocalRpcServer({
      pipePath,
      token,
      fastify,
      instanceId,
      commandOutputBatchMs: 16,
      elicitationBroker,
      sessionPool,
      commandJobs: fakeJobs.manager,
      getInstanceToken: () => instanceToken,
    })
    await rpcServer.start()

    const client = await connectRpcClient(pipePath)
    await client.call('rpc.authenticate', { token })

    // 1. subagent.lifecycle push (zero polling)
    const lifecyclePromise = client.waitForNotification(
      'subagent.lifecycle',
      p => p.runId === 'sub-run-42',
    )
    // Main-agent event should be ignored
    emitAgentLifecycleEvent({
      tenantId: 'default',
      sessionId: 'root-sess',
      type: 'agent.started',
      payload: { kind: 'main', runId: 'main-run-1', status: 'running' },
    })
    emitAgentLifecycleEvent({
      tenantId: 'default',
      sessionId: 'root-sess',
      type: 'agent.completed',
      payload: {
        kind: 'subagent',
        runId: 'sub-run-42',
        parentSessionId: 'root-sess',
        childSessionId: 'child-sess-42',
        status: 'succeeded',
      },
    })
    const lifecycle = await lifecyclePromise
    expect(lifecycle.runId).toBe('sub-run-42')
    expect(lifecycle.parentSessionId).toBe('root-sess')
    expect(lifecycle.childSessionId).toBe('child-sess-42')
    expect(lifecycle.status).toBe('succeeded')
    expect(lifecycle.phase).toBe('agent.completed')
    expect(typeof lifecycle.timestamp).toBe('number')
    expect(client.notifications.some(n => n.params.runId === 'main-run-1')).toBe(false)

    // 2. mcp.elicitation.request -> mcp.elicitation.respond closed loop
    const elicitationNotifPromise = client.waitForNotification('mcp.elicitation.request')
    const elicitationResultPromise = elicitationBroker.request({
      ctx: {
        tenantId: 'default',
        sessionId: 'sess-mcp-1',
        currentToolCallId: 'tc-mcp-1',
        emitMcpElicitation: vi.fn(),
      } as unknown as Parameters<McpElicitationBroker['request']>[0]['ctx'],
      serverId: 'srv-1',
      serverName: 'Demo MCP',
      params: {
        message: '请输入确认口令',
        requestedSchema: {
          type: 'object',
          properties: {
            confirm: { type: 'string' },
          },
          required: ['confirm'],
        },
      },
    })

    const elicitationNotif = await elicitationNotifPromise
    expect(elicitationNotif.serverId).toBe('srv-1')
    expect(elicitationNotif.serverName).toBe('Demo MCP')
    expect(elicitationNotif.sessionId).toBe('sess-mcp-1')
    expect(elicitationNotif.toolCallId).toBe('tc-mcp-1')
    expect(elicitationNotif.message).toBe('请输入确认口令')
    expect(typeof elicitationNotif.requestId).toBe('string')

    const respondRes = await client.call<{ ok: boolean }>('mcp.elicitation.respond', {
      requestId: elicitationNotif.requestId,
      action: 'accept',
      content: { confirm: 'YES-42' },
      sessionId: 'sess-mcp-1',
      tenantId: 'default',
    })
    expect(respondRes.ok).toBe(true)

    const settled = await elicitationResultPromise
    expect(settled).toEqual({
      action: 'accept',
      content: { confirm: 'YES-42' },
    })

    // 3. mcp.server.event push via McpSessionPool global read-only listener
    const mcpEventPromise = client.waitForNotification('mcp.server.event')
    ;(
      sessionPool as unknown as {
        emitEvent: (
          entry: { serverId: string; serverName: string; sessionId: string; activeContexts: unknown[] },
          event: Record<string, unknown>,
        ) => void
      }
    ).emitEvent(
      { serverId: 'srv-1', serverName: 'Demo MCP', sessionId: 'sess-mcp-1', activeContexts: [] },
      { kind: 'log', level: 'info', message: 'MCP ready' },
    )
    const mcpEvent = await mcpEventPromise
    expect(mcpEvent.serverId).toBe('srv-1')
    expect(mcpEvent.serverName).toBe('Demo MCP')
    expect(mcpEvent.sessionId).toBe('sess-mcp-1')
    expect(mcpEvent.event).toEqual({ kind: 'log', level: 'info', message: 'MCP ready' })

    // 4. command.job.subscribe + 16ms batching + stdin + cancel + unsubscribe
    const subRes = await client.call<{ ok: boolean; subscribed: boolean }>('command.job.subscribe', {
      jobId: 'job-live-1',
    })
    expect(subRes).toEqual({ ok: true, jobId: 'job-live-1', subscribed: true })
    expect(fakeJobs.subscribeCount).toBe(1)
    expect(rpcServer.activeCommandSubscriptionCount).toBe(1)

    const deltaPromise = client.waitForNotification(
      'command.output.delta',
      p => p.jobId === 'job-live-1' && p.stream === 'stdout',
    )
    fakeJobs.emitDelta('job-live-1', {
      jobId: 'job-live-1',
      stream: 'stdout',
      delta: 'hello ',
      offset: 0,
      seq: 1,
    })
    fakeJobs.emitDelta('job-live-1', {
      jobId: 'job-live-1',
      stream: 'stdout',
      delta: '世界\n',
      offset: 6,
      seq: 2,
    })
    const batchedDelta = await deltaPromise
    expect(batchedDelta.jobId).toBe('job-live-1')
    expect(batchedDelta.sessionId).toBe('sess-cmd-1')
    expect(batchedDelta.stream).toBe('stdout')
    expect(batchedDelta.chunk).toBe('hello 世界\n')
    expect(batchedDelta.offset).toBe(6)

    // stdin + resize
    await client.call('command.job.stdin', {
      jobId: 'job-live-1',
      data: 'ls -la\n',
      cols: 140,
      rows: 40,
    })
    expect(fakeJobs.resizeCalls).toEqual([{ jobId: 'job-live-1', cols: 140, rows: 40 }])
    expect(fakeJobs.stdinCalls).toEqual([
      { jobId: 'job-live-1', data: 'ls -la\n', closeStdin: undefined, sessionId: 'sess-cmd-1' },
    ])

    // completion eof + exitCode
    const eofPromise = client.waitForNotification(
      'command.output.delta',
      p => p.jobId === 'job-live-1' && p.eof === true,
    )
    fakeJobs.emitComplete('job-live-1', 0)
    const eofNotif = await eofPromise
    expect(eofNotif.eof).toBe(true)
    expect(eofNotif.exitCode).toBe(0)

    // cancel command job
    const cancelJobRes = await client.call<{ ok: boolean; job: { status: string } }>(
      'command.job.cancel',
      { jobId: 'job-live-1' },
    )
    expect(cancelJobRes.ok).toBe(true)
    expect(cancelJobRes.job.status).toBe('cancelled')

    // 5. Server close cleans up all active sockets & subscriptions without listener leaks
    await rpcServer.close()
    await client.closed
    expect(rpcServer.clientCount).toBe(0)
    expect(rpcServer.activeSocketCount).toBe(0)
    expect(rpcServer.activeCommandSubscriptionCount).toBe(0)
    expect(fakeJobs.unsubscribeCount).toBe(fakeJobs.subscribeCount)
    if (process.platform !== 'win32') {
      expect(fs.existsSync(pipePath)).toBe(false)
    }

    // Emitting events after close must not throw or leak
    emitAgentLifecycleEvent({
      tenantId: 'default',
      sessionId: 'after-close',
      type: 'agent.completed',
      payload: { kind: 'subagent', runId: 'after-close-run', status: 'succeeded' },
    })
    rpcServer = null
  })
})
