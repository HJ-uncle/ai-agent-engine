import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const packageDir = path.resolve(scriptDir, '..')
const require = createRequire(path.join(packageDir, 'package.json'))

const cjsRoot = require(path.join(packageDir, 'dist/index.js'))
const cjsClient = require(path.join(packageDir, 'dist/client/index.js'))
const esmRoot = await import(pathToFileURL(path.join(packageDir, 'dist/esm/index.js')).href)
const esmClient = await import(pathToFileURL(path.join(packageDir, 'dist/esm/client/index.js')).href)

function createMockServer() {
  const recorded = []
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')

    recorded.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: { ...req.headers },
      rawBody,
    })

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', uptime: 12.3, timestamp: '2026-12-25T00:00:00Z', version: '2.0.0' }))
      return
    }

    if (url.pathname === '/api/v1/echo-headers') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 200, message: 'ok', data: { headers: req.headers, body: rawBody } }))
      return
    }

    if (url.pathname === '/api/v1/strict-delete' && req.method === 'DELETE') {
      // 模拟 Fastify v5：当空请求体却带 Content-Type: application/json 时直接 400
      if (req.headers['content-type']?.includes('application/json') && rawBody.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          statusCode: 400,
          code: 'FST_ERR_CTP_EMPTY_JSON_BODY',
          message: "Body cannot be empty when content-type is set to 'application/json'",
        }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 200, message: 'ok', data: { deleted: true } }))
      return
    }

    if (url.pathname === '/api/v1/api-error') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 40301, message: 'Permission denied', data: { role: 'admin' } }))
      return
    }

    if (url.pathname === '/api/v1/http-error') {
      res.writeHead(502, { 'Content-Type': 'text/plain' })
      res.end('Bad Gateway')
      return
    }

    if (url.pathname === '/api/v1/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ code: 200, message: 'ok', data: { ok: true } }))
        }
      }, 300)
      return
    }

    if (url.pathname === '/api/v1/workspace/upload' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        code: 200,
        message: 'ok',
        data: {
          path: 'uploads/hello.txt',
          size: rawBody.length,
          filename: 'hello.txt',
        },
      }))
      return
    }

    if (url.pathname === '/api/v1/knowledge/bases' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        code: 200,
        message: 'ok',
        data: [{ id: 'kb-1', tenantId: 'default', name: 'Docs', description: '', createdAt: 1, updatedAt: 1 }],
      }))
      return
    }

    if (url.pathname === '/api/v1/toolkits' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        code: 200,
        message: 'ok',
        data: { toolkits: [{ id: 'skill-management', name: 'Skill Management', available: true }] },
      }))
      return
    }

    if (url.pathname === '/api/v1/chat' && req.method === 'POST') {
      const payload = JSON.parse(rawBody || '{}')
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })

      if (payload.metadata?.mode === 'slow-stream') {
        // 超过 client.timeout (80ms)，验证 SSE 读取阶段不被普通超时误杀
        res.write('data: {"type":"thinking","thinking":"step1"}\r\n\r\n')
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write('data: {"content":"after-delay"}\r\n\r\n')
            res.write('data: {"usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15}}\r\n\r\n')
            res.write('data: [DONE]\r\n\r\n')
            res.end()
          }
        }, 160)
        req.on('close', () => clearTimeout(timer))
        return
      }

      if (payload.metadata?.mode === 'hang') {
        res.write('data: {"content":"part1"}\n\n')
        // 保持连接直到客户端 abort
        return
      }

      // 分片 + \r\n 混合测试
      res.write('data: {"type":"thinking","thinking":"analyzing"}\r\n\r\n')
      res.write('data: {"type":"tool_call","name":"read_file"}\r\n')
      res.write('data: {"con')
      setTimeout(() => {
        res.write('tent":"Hello, "}\r\n\r\n')
        res.write('data: {"content":"Aether!"}\n\n')
        res.write('data: {"usage":{"promptTokens":12,"completionTokens":4,"totalTokens":16}}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      }, 20)
      return
    }

    if (url.pathname === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' })
      res.end('# HELP up 1\nup 1\n')
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: 40400, message: 'Not Found', data: null }))
  })

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        recorded,
        close: () => new Promise(r => server.close(r)),
      })
    })
  })
}

test('dual exports (CJS + ESM, root + /client) expose expected symbols', () => {
  for (const mod of [cjsRoot, esmRoot]) {
    assert.equal(typeof mod.AgentEngineSdk, 'function')
    assert.equal(typeof mod.AgentClient, 'function')
    assert.equal(typeof mod.EngineHttpError, 'function')
    assert.equal(typeof mod.EngineApiError, 'function')
    assert.equal(typeof mod.EngineHttpTimeoutError, 'function')
    assert.equal(typeof mod.EngineHttpAbortedError, 'function')
  }
  for (const mod of [cjsClient, esmClient]) {
    assert.equal(typeof mod.AgentClient, 'function')
    assert.equal(typeof mod.EngineApiError, 'function')
    assert.equal(mod.AgentEngineSdk, undefined, 'client subpath must not pull in Node AgentEngineSdk')
  }
})

test('agent-engine-sdk/client ESM output contains zero Node built-in imports', () => {
  const clientEsmDir = path.join(packageDir, 'dist/esm/client')
  const files = fs.readdirSync(clientEsmDir).filter(f => f.endsWith('.js'))
  assert.ok(files.length >= 4)
  for (const file of files) {
    const src = fs.readFileSync(path.join(clientEsmDir, file), 'utf8')
    assert.doesNotMatch(src, /from\s+['"](node:)?(fs|path|child_process|net|os|crypto|http|https)['"]/)
    assert.doesNotMatch(src, /\b__dirname\b|\b__filename\b/)
  }
})

test('headers mapping, conditional Content-Type, FormData upload and error classes', async () => {
  const mock = await createMockServer()
  try {
    const client = new esmClient.AgentClient({
      baseUrl: mock.baseUrl,
      apiKey: 'my-api-key',
      bearerToken: 'my-jwt',
      instanceToken: 'my-inst-token',
      headers: { 'X-Custom-Trace': 'trace-42' },
      timeout: 80,
    })

    // 1. 鉴权头映射 & GET 无 Content-Type
    const echoed = await client.request('GET', '/api/v1/echo-headers')
    assert.equal(echoed.headers['x-api-key'], 'my-api-key')
    assert.equal(echoed.headers['authorization'], 'Bearer my-jwt')
    assert.equal(echoed.headers['x-aether-instance-token'], 'my-inst-token')
    assert.equal(echoed.headers['x-custom-trace'], 'trace-42')
    assert.equal(echoed.headers['content-type'], undefined)
    assert.ok(echoed.headers['x-request-id'])

    // 2. 空请求体 DELETE 不带 Content-Type: application/json（通过严格 Fastify 模拟）
    const deleted = await client.request('DELETE', '/api/v1/strict-delete')
    assert.deepEqual(deleted, { deleted: true })

    // 3. FormData 上传自动生成 multipart boundary，不被覆盖成 application/json
    const form = new FormData()
    form.append('file', new Blob(['hello world'], { type: 'text/plain' }), 'hello.txt')
    form.append('sessionId', 's1')
    const uploaded = await client.workspace.uploadForm(form)
    assert.equal(uploaded.filename, 'hello.txt')
    const uploadReq = mock.recorded.at(-1)
    assert.match(uploadReq.headers['content-type'], /^multipart\/form-data; boundary=/)

    // 4. 新增核对路由：knowledge.bases.list & tools.listToolkits & getMetrics
    const bases = await client.knowledge.bases.list()
    assert.equal(bases[0].id, 'kb-1')
    const toolkits = await client.tools.listToolkits()
    assert.equal(toolkits.toolkits[0].id, 'skill-management')
    const metrics = await client.getMetrics()
    assert.match(metrics, /up 1/)

    // 5. 业务码非 200 -> EngineApiError
    await assert.rejects(
      () => client.request('GET', '/api/v1/api-error'),
      err => err instanceof esmClient.EngineApiError && err.code === 40301 && err.message.includes('Permission denied'),
    )

    // 6. HTTP 非 2xx -> EngineHttpError
    await assert.rejects(
      () => client.request('GET', '/api/v1/http-error'),
      err => err instanceof esmClient.EngineHttpError && err.status === 502,
    )

    // 7. 普通请求超时 -> EngineHttpTimeoutError
    await assert.rejects(
      () => client.request('GET', '/api/v1/slow', { timeoutMs: 40 }),
      err => err instanceof esmClient.EngineHttpTimeoutError && err.timeoutMs === 40,
    )

    // 8. 外部取消 -> EngineHttpAbortedError
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)
    await assert.rejects(
      () => client.request('GET', '/api/v1/slow', { signal: ac.signal, timeoutMs: 5000 }),
      err => err instanceof esmClient.EngineHttpAbortedError,
    )
  } finally {
    await mock.close()
  }
})

test('SSE streaming supports chunked CRLF, chatEvents, long streams without timeout kill, and AbortSignal', async () => {
  const mock = await createMockServer()
  try {
    // 故意设极短普通请求 timeout (80ms)，验证 SSE 读取阶段不被掐断
    const client = new cjsClient.AgentClient({
      baseUrl: mock.baseUrl,
      timeout: 80,
    })

    // 1. chatEvents 完整透出 thinking + tool_call + content + usage
    const events = []
    for await (const ev of client.chatEvents({ sessionId: 's1', message: 'hi' })) {
      events.push(ev)
    }
    assert.equal(events[0].thinking, 'analyzing')
    assert.equal(events[1].type, 'tool_call')
    const combined = events.map(e => e.content ?? '').join('')
    assert.equal(combined, 'Hello, Aether!')
    assert.equal(events.at(-1).usage.totalTokens, 16)

    // 2. 长耗时流（160ms > client.timeout 80ms）正常完成
    const res = await client.chatWithUsage({
      sessionId: 's1',
      message: 'long',
      metadata: { mode: 'slow-stream' },
    })
    assert.equal(res.content, 'after-delay')
    assert.equal(res.usage?.totalTokens, 15)

    // 3. 外部 AbortSignal 主动取消正在挂起的流
    const ac = new AbortController()
    const received = []
    await assert.rejects(async () => {
      for await (const chunk of client.chat(
        { sessionId: 's1', message: 'hang', metadata: { mode: 'hang' } },
        { signal: ac.signal },
      )) {
        received.push(chunk)
        ac.abort()
      }
    }, err => err instanceof cjsClient.EngineHttpAbortedError)
    assert.deepEqual(received, ['part1'])
  } finally {
    await mock.close()
  }
})

test('AgentEngineSdk remote lifecycle exposes sdk.client and forwards credentials', async () => {
  const mock = await createMockServer()
  try {
    const sdk = new esmRoot.AgentEngineSdk({
      mode: 'remote',
      remote: { baseUrl: mock.baseUrl },
      apiKey: 'sdk-key',
      instanceToken: 'sdk-inst',
    })

    // 未启动访问 sdk.client 抛出清晰提示
    assert.throws(() => sdk.client, /not started/i)

    const { baseUrl } = await sdk.start()
    assert.equal(baseUrl, mock.baseUrl)
    assert.equal(sdk.started, true)

    const health = await sdk.healthCheck()
    assert.equal(health.ok, true)
    assert.equal(health.version, '2.0.0')

    const echoed = await sdk.client.request('GET', '/api/v1/echo-headers')
    assert.equal(echoed.headers['x-api-key'], 'sdk-key')
    assert.equal(echoed.headers['x-aether-instance-token'], 'sdk-inst')

    await sdk.stop()
    assert.equal(sdk.started, false)
    assert.throws(() => sdk.client, /not started/i)
  } finally {
    await mock.close()
  }
})
