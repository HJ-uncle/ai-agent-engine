import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { ToolRegistry } from '../../../core/tool-registry/index.js'
import { initDb, closeDb } from '../../../storage/sqlite/db.js'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import { mcpRoutes } from '../../../api/http/routes/mcp.js'
import { createToolRegistry } from '../../registry-factory.js'
import { HTTPMCPClient } from '../client.js'
import { McpElicitationBroker, mcpElicitationBroker } from '../elicitation-broker.js'
import { McpSessionPool, mcpSessionPool } from '../session-pool.js'
import { registerMCPTools } from '../loader.js'
import { createMcpCapabilityTools, MCP_CAPABILITY_TOOL_NAMES } from '../capability-tools.js'
import type {
  MCPServerConfig,
  McpElicitationWireEvent,
  McpServerWireEvent,
} from '../types.js'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(stepMs)
  }
  throw new Error('waitFor timed out')
}

let root: string
let ctx: AgentContext
const clients: HTTPMCPClient[] = []
const pools: McpSessionPool[] = []
const servers: http.Server[] = []

beforeAll(async () => {
  await initDb()
})

afterAll(() => {
  closeDb()
})

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-mcp-w22-'))
  vi.stubEnv('MCP_CONFIG_PATH', path.join(root, 'mcp.json'))
  vi.stubEnv('AETHER_GLOBAL_DIR', path.join(root, 'global'))
  ctx = {
    tenantId: 'tenant-w22',
    sessionId: path.basename(root),
    projectRoot: root,
    workspaceDir: root,
  } as AgentContext
  setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
})

afterEach(async () => {
  await mcpSessionPool.disconnectAll()
  await Promise.all(pools.splice(0).map(pool => pool.disconnectAll()))
  await Promise.all(clients.splice(0).map(client => client.disconnect()))
  mcpElicitationBroker.cancelAll()
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  clearSecurityMode(ctx.tenantId, ctx.sessionId)
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

/**
 * Real Node subprocess mock MCP server speaking bidirectional JSON-RPC 2.0 over stdio:
 * - Advertises tools.listChanged, resources.subscribe/listChanged, prompts.listChanged, logging
 * - Supports tools/list, tools/call (progress burst, elicitation, unknown server request, hot-swap tools, logs)
 * - Supports resources/list, resources/templates/list, resources/read (text, large text, blob), subscribe/unsubscribe
 * - Supports prompts/list, prompts/get
 */
function createStdioMockServerConfig(extra?: Partial<MCPServerConfig>): MCPServerConfig {
  const scriptPath = path.join(root, `mock-stdio-mcp-${Math.random().toString(16).slice(2)}.cjs`)
  const script = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });

let clientCapabilities = {};
let dynamicTools = [
  { name: 'alpha', description: 'Alpha tool', inputSchema: { type: 'object', properties: { mode: { type: 'string' } } } },
  { name: 'removable', description: 'Removable tool', inputSchema: { type: 'object' } },
  { name: 'disabled_tool', description: 'Disabled tool', inputSchema: { type: 'object' } },
];
let nextServerReqId = 1000;
const serverPending = new Map();
const subscribedUris = new Set();

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
function sendResult(id, result) {
  write({ jsonrpc: '2.0', id, result });
}
function sendError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}
function sendNotification(method, params) {
  write({ jsonrpc: '2.0', method, params });
}
function sendServerRequest(method, params) {
  const id = 'srv-' + (nextServerReqId++);
  return new Promise((resolve) => {
    serverPending.set(id, resolve);
    write({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Response from client to a server-initiated request
  if (msg.id !== undefined && !msg.method) {
    const resolver = serverPending.get(msg.id);
    if (resolver) {
      serverPending.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  // Client notifications
  if (msg.id === undefined) return;

  const { id, method, params = {} } = msg;

  if (method === 'initialize') {
    clientCapabilities = params.capabilities || {};
    return sendResult(id, {
      protocolVersion: params.protocolVersion || '2025-06-18',
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        logging: {},
      },
      serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
    });
  }

  if (method === 'tools/list') {
    return sendResult(id, { tools: dynamicTools });
  }

  if (method === 'resources/list') {
    return sendResult(id, {
      resources: [
        { uri: 'file:///notes.txt', name: 'notes.txt', mimeType: 'text/plain', description: 'Sample text' },
        { uri: 'file:///large.txt', name: 'large.txt', mimeType: 'text/plain', description: 'Oversized text' },
        { uri: 'file:///image.bin', name: 'image.bin', mimeType: 'application/octet-stream', description: 'Binary blob' },
      ],
    });
  }

  if (method === 'resources/templates/list') {
    return sendResult(id, {
      resourceTemplates: [
        { uriTemplate: 'file:///docs/{slug}.md', name: 'doc-template', mimeType: 'text/markdown' },
      ],
    });
  }

  if (method === 'resources/read') {
    if (params.uri === 'file:///notes.txt') {
      return sendResult(id, {
        contents: [{ uri: params.uri, mimeType: 'text/plain', text: 'Hello MCP resources!' }],
      });
    }
    if (params.uri === 'file:///large.txt') {
      return sendResult(id, {
        contents: [{ uri: params.uri, mimeType: 'text/plain', text: 'A'.repeat(80 * 1024) }],
      });
    }
    if (params.uri === 'file:///image.bin') {
      const buf = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      return sendResult(id, {
        contents: [{ uri: params.uri, mimeType: 'application/octet-stream', blob: buf.toString('base64') }],
      });
    }
    return sendError(id, -32602, 'Unknown resource URI');
  }

  if (method === 'resources/subscribe') {
    subscribedUris.add(params.uri);
    sendResult(id, {});
    setTimeout(() => {
      if (subscribedUris.has(params.uri)) {
        sendNotification('notifications/resources/updated', { uri: params.uri });
      }
    }, 30);
    return;
  }

  if (method === 'resources/unsubscribe') {
    subscribedUris.delete(params.uri);
    return sendResult(id, {});
  }

  if (method === 'prompts/list') {
    return sendResult(id, {
      prompts: [
        {
          name: 'code_review',
          description: 'Review code with focus',
          arguments: [{ name: 'language', required: true }],
        },
      ],
    });
  }

  if (method === 'prompts/get') {
    if (params.name === 'code_review') {
      const lang = (params.arguments && params.arguments.language) || 'TypeScript';
      return sendResult(id, {
        description: 'Code review prompt',
        messages: [
          { role: 'user', content: { type: 'text', text: 'Please review this ' + lang + ' code.' } },
        ],
      });
    }
    return sendError(id, -32602, 'Unknown prompt');
  }

  if (method === 'tools/call') {
    const toolName = params.name;
    const args = params.arguments || {};
    const progressToken = params._meta && params._meta.progressToken;

    if (args.mode === 'echo_caps') {
      return sendResult(id, { content: [{ type: 'text', text: JSON.stringify(clientCapabilities) }] });
    }

    if (args.mode === 'swap_tools') {
      dynamicTools = [
        { name: 'alpha', description: 'Alpha tool v2', inputSchema: { type: 'object', properties: { mode: { type: 'string' } } } },
        { name: 'beta_added', description: 'Newly added beta tool', inputSchema: { type: 'object' } },
        { name: 'disabled_tool', description: 'Disabled tool', inputSchema: { type: 'object' } },
      ];
      // Send rapid duplicate list_changed notifications to verify 250ms debounce
      sendNotification('notifications/tools/list_changed', {});
      setTimeout(() => sendNotification('notifications/tools/list_changed', {}), 20);
      setTimeout(() => sendNotification('notifications/tools/list_changed', {}), 40);
      return sendResult(id, { content: [{ type: 'text', text: 'tools swapped' }] });
    }

    if (args.mode === 'progress_burst') {
      for (let i = 1; i <= 10; i++) {
        sendNotification('notifications/progress', {
          progressToken,
          progress: i * 10,
          total: 100,
          message: 'step-' + i,
        });
      }
      await new Promise(r => setTimeout(r, 150));
      return sendResult(id, { content: [{ type: 'text', text: 'token=' + String(progressToken) }] });
    }

    if (args.mode === 'emit_logs') {
      sendNotification('notifications/message', { level: 'debug', logger: 'mock', data: 'debug-hidden' });
      sendNotification('notifications/message', { level: 'info', logger: 'mock', data: 'info-hidden' });
      sendNotification('notifications/message', { level: 'warning', logger: 'mock', data: 'warn-visible' });
      return sendResult(id, { content: [{ type: 'text', text: 'logs emitted' }] });
    }

    if (args.mode === 'unknown_server_request') {
      const resp = await sendServerRequest('sampling/unknownMethod', { foo: 'bar' });
      return sendResult(id, { content: [{ type: 'text', text: JSON.stringify(resp) }] });
    }

    if (args.mode === 'elicit_valid') {
      const resp = await sendServerRequest('elicitation/create', {
        message: 'Provide API credentials',
        requestedSchema: {
          type: 'object',
          properties: {
            apiKey: { type: 'string', minLength: 3 },
            retries: { type: 'integer', minimum: 1, maximum: 5 },
            dryRun: { type: 'boolean' },
          },
          required: ['apiKey'],
          additionalProperties: false,
        },
      });
      return sendResult(id, { content: [{ type: 'text', text: JSON.stringify(resp) }] });
    }

    if (args.mode === 'elicit_invalid_nested') {
      const resp = await sendServerRequest('elicitation/create', {
        message: 'Invalid nested object',
        requestedSchema: {
          type: 'object',
          properties: {
            nested: { type: 'object', properties: { a: { type: 'string' } } },
          },
        },
      });
      return sendResult(id, { content: [{ type: 'text', text: JSON.stringify(resp) }] });
    }

    if (args.mode === 'elicit_invalid_array') {
      const resp = await sendServerRequest('elicitation/create', {
        message: 'Invalid array',
        requestedSchema: {
          type: 'object',
          properties: {
            tags: { type: 'array', items: { type: 'string' } },
          },
        },
      });
      return sendResult(id, { content: [{ type: 'text', text: JSON.stringify(resp) }] });
    }

    if (args.mode === 'elicit_invalid_ref') {
      const resp = await sendServerRequest('elicitation/create', {
        message: 'Invalid ref',
        requestedSchema: {
          type: 'object',
          $ref: '#/defs/evil',
          properties: { a: { type: 'string' } },
        },
      });
      return sendResult(id, { content: [{ type: 'text', text: JSON.stringify(resp) }] });
    }

    if (args.mode === 'elicit_invalid_external_schema') {
      const resp = await sendServerRequest('elicitation/create', {
        message: 'Invalid external schema',
        requestedSchema: {
          $schema: 'https://evil.example/schema.json',
          type: 'object',
          properties: { a: { type: 'string' } },
        },
      });
      return sendResult(id, { content: [{ type: 'text', text: JSON.stringify(resp) }] });
    }

    return sendResult(id, { content: [{ type: 'text', text: 'called:' + toolName }] });
  }

  return sendError(id, -32601, 'Method not found');
});
`
  fs.writeFileSync(scriptPath, script, 'utf8')
  return {
    id: 'mock_stdio',
    name: 'Mock Stdio MCP',
    transportType: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    ...extra,
  }
}

async function createHttpServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return `http://127.0.0.1:${addr.port}`
}

describe('MCP bidirectional protocol, session pool, elicitation, resources & prompts (W2-2)', () => {
  it('saves serverCapabilities, conditionally advertises elicitation, and replies -32601 to unknown server requests', async () => {
    const config = createStdioMockServerConfig()

    const withoutElicit = new HTTPMCPClient(config, ctx, { supportsElicitation: false, keepAlive: true })
    clients.push(withoutElicit)
    await withoutElicit.connect()
    expect(withoutElicit.getServerCapabilities()).toMatchObject({
      tools: { listChanged: true },
      resources: { subscribe: true, listChanged: true },
      prompts: { listChanged: true },
      logging: {},
    })
    const capsWithout = JSON.parse(await withoutElicit.callTool('alpha', { mode: 'echo_caps' }))
    expect(capsWithout).toEqual({})

    const withElicit = new HTTPMCPClient(config, ctx, { supportsElicitation: true, keepAlive: true })
    clients.push(withElicit)
    await withElicit.connect()
    const capsWith = JSON.parse(await withElicit.callTool('alpha', { mode: 'echo_caps' }))
    expect(capsWith).toEqual({ elicitation: {} })

    const unknownResp = JSON.parse(await withElicit.callTool('alpha', { mode: 'unknown_server_request' }))
    expect(unknownResp.error).toMatchObject({ code: -32601 })
    expect(unknownResp.error.message).toContain('Method not found')
  }, 15_000)

  it('hot-refreshes ToolRegistry on debounced tools/list_changed and throttles progress/log/resource notifications over stdio', async () => {
    const pool = new McpSessionPool({
      toolsChangedDebounceMs: 250,
      progressThrottleMs: 100,
      logThrottleMs: 80,
    })
    pools.push(pool)

    const events: McpServerWireEvent[] = []
    const config = createStdioMockServerConfig()
    const entry = await pool.acquire({
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      config,
      eventSink: (ev) => events.push(ev),
    })

    const registry = new ToolRegistry()
    const initialDefs = await entry.client.listTools()
    pool.bindRegistry(
      entry,
      {
        registry,
        disabledTools: ['disabled_tool'],
        eagerLimit: 8,
      },
      initialDefs,
    )

    expect(registry.has('mcp_mock_stdio_alpha')).toBe(true)
    expect(registry.has('mcp_mock_stdio_removable')).toBe(true)
    expect(registry.has('mcp_mock_stdio_disabled_tool')).toBe(false)

    // 1. Trigger tools/list_changed burst -> 250ms debounce -> diff unregister/register
    const turnCtx: AgentContext = {
      ...ctx,
      currentToolCallId: 'call-swap-1',
      emitMcpEvent: (ev) => events.push(ev),
    }
    const swapRes = await registry.execute('mcp_mock_stdio_alpha', { mode: 'swap_tools' }, turnCtx)
    expect(swapRes.success).toBe(true)

    await waitFor(() => registry.has('mcp_mock_stdio_beta_added'))
    expect(registry.has('mcp_mock_stdio_removable')).toBe(false)
    expect(registry.has('mcp_mock_stdio_disabled_tool')).toBe(false)
    expect(events.filter(e => e.kind === 'tools_changed')).toHaveLength(1)

    // 2. Progress burst (10 rapid notifications) -> throttled in 100ms window keeping latest value (100)
    const progCtx: AgentContext = {
      ...ctx,
      currentToolCallId: 'call-prog-1',
      emitMcpEvent: (ev) => events.push(ev),
    }
    const progRes = await registry.execute('mcp_mock_stdio_alpha', { mode: 'progress_burst' }, progCtx)
    expect(progRes.success).toBe(true)
    expect(progRes.output).toMatch(/token=mcp-prog-\d+/)

    const progressEvents = events.filter(e => e.kind === 'progress')
    expect(progressEvents.length).toBeGreaterThanOrEqual(1)
    expect(progressEvents.length).toBeLessThan(10)
    const lastProgress = progressEvents[progressEvents.length - 1]
    expect(lastProgress).toMatchObject({
      kind: 'progress',
      serverId: 'mock_stdio',
      toolCallId: 'call-prog-1',
      progress: 100,
      total: 100,
      message: 'step-10',
    })

    // 3. Logging notification: debug/info filtered out from mcpEvent, warning+ forwarded
    const logRes = await registry.execute('mcp_mock_stdio_alpha', { mode: 'emit_logs' }, progCtx)
    expect(logRes.success).toBe(true)
    await waitFor(() => events.some(e => e.kind === 'log'))
    const logEvents = events.filter(e => e.kind === 'log')
    expect(logEvents).toHaveLength(1)
    expect(logEvents[0]).toMatchObject({
      kind: 'log',
      level: 'warning',
      logger: 'mock',
      message: 'warn-visible',
    })

    // 4. Resource subscribe -> server pushes notifications/resources/updated
    await entry.client.subscribeResource('file:///notes.txt')
    await waitFor(() => events.some(e => e.kind === 'resource_updated' && e.uri === 'file:///notes.txt'))
    await entry.client.unsubscribeResource('file:///notes.txt')
  }, 20_000)

  it('exercises all 6 MCP capability tools (resources/prompts), enforces size protections, safe mode policy, and lazy registration', async () => {
    const pool = new McpSessionPool()
    pools.push(pool)
    const config = createStdioMockServerConfig()
    await pool.acquire({
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      config,
    })

    const registry = new ToolRegistry()
    for (const tool of createMcpCapabilityTools(pool)) {
      registry.register(tool, { description: tool.description, parameters: tool.parameters })
    }

    // List resources + templates
    const listed = await registry.execute('mcp_list_resources', { serverId: 'mock_stdio', includeTemplates: true }, ctx)
    expect(listed.success).toBe(true)
    const listedJson = JSON.parse(listed.output)
    expect(listedJson.resources).toHaveLength(3)
    expect(listedJson.resourceTemplates).toHaveLength(1)

    // Read normal text
    const readText = await registry.execute('mcp_read_resource', { serverId: 'mock_stdio', uri: 'file:///notes.txt' }, ctx)
    expect(readText.success).toBe(true)
    expect(JSON.parse(readText.output).contents[0]).toMatchObject({
      kind: 'text',
      text: 'Hello MCP resources!',
    })

    // Read oversized text -> truncated safely
    const readLarge = await registry.execute('mcp_read_resource', { serverId: 'mock_stdio', uri: 'file:///large.txt' }, ctx)
    expect(readLarge.success).toBe(true)
    const largeItem = JSON.parse(readLarge.output).contents[0]
    expect(largeItem.truncated).toBe(true)
    expect(largeItem.totalChars).toBe(80 * 1024)
    expect(largeItem.text.length).toBeLessThan(70 * 1024)

    // Read binary blob -> byteLength summary without dumping base64
    const readBlob = await registry.execute('mcp_read_resource', { serverId: 'mock_stdio', uri: 'file:///image.bin' }, ctx)
    expect(readBlob.success).toBe(true)
    const blobItem = JSON.parse(readBlob.output).contents[0]
    expect(blobItem.kind).toBe('blob')
    expect(blobItem.byteLength).toBe(10)
    expect(blobItem.blob).toBeUndefined()
    expect(blobItem.sha256).toMatch(/^[a-f0-9]{64}$/)

    // Subscribe & unsubscribe
    const sub = await registry.execute('mcp_subscribe_resource', { serverId: 'mock_stdio', uri: 'file:///notes.txt' }, ctx)
    expect(sub.success).toBe(true)
    const unsub = await registry.execute('mcp_unsubscribe_resource', { serverId: 'mock_stdio', uri: 'file:///notes.txt' }, ctx)
    expect(unsub.success).toBe(true)

    // List prompts & get prompt
    const prompts = await registry.execute('mcp_list_prompts', { serverId: 'mock_stdio' }, ctx)
    expect(prompts.success).toBe(true)
    expect(JSON.parse(prompts.output).prompts[0].name).toBe('code_review')

    const prompt = await registry.execute('mcp_get_prompt', {
      serverId: 'mock_stdio',
      name: 'code_review',
      arguments: { language: 'Rust' },
    }, ctx)
    expect(prompt.success).toBe(true)
    expect(JSON.parse(prompt.output).messages[0].content.text).toContain('Rust')

    // Safe mode blocks ALL 6 capability tools via extensionPolicy preflight
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'safe')
    for (const toolName of MCP_CAPABILITY_TOOL_NAMES) {
      const blocked = await registry.execute(toolName, { serverId: 'mock_stdio', uri: 'file:///notes.txt', name: 'code_review' }, ctx)
      expect(blocked.success).toBe(false)
      expect(blocked.metadata).toMatchObject({ blocked: true, securityMode: 'safe' })
    }
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')

    // Registry factory: without bound MCP server -> capability tools NOT registered
    const emptySession = { tenantId: ctx.tenantId, sessionId: `${ctx.sessionId}-empty` }
    const { registry: emptyReg } = await createToolRegistry({
      securityContext: emptySession,
      workspaceRoot: root,
      allowedMcpServers: [],
    })
    for (const toolName of MCP_CAPABILITY_TOOL_NAMES) {
      expect(emptyReg.has(toolName)).toBe(false)
    }

    // Registry factory: with bound inline MCP server -> capability tools registered lazily (load_tools candidates)
    const boundSession = { tenantId: ctx.tenantId, sessionId: `${ctx.sessionId}-bound` }
    const { registry: boundReg } = await createToolRegistry({
      securityContext: boundSession,
      workspaceRoot: root,
      inlineMcpServers: [{
        id: 'bound_stdio',
        name: 'Bound Stdio',
        transportType: 'stdio',
        command: config.command,
        args: config.args,
      }],
    })
    const candidates = new Set(boundReg.modelToolLoadingCandidates())
    for (const toolName of MCP_CAPABILITY_TOOL_NAMES) {
      expect(boundReg.has(toolName)).toBe(true)
      expect(candidates.has(toolName)).toBe(true)
    }
    await mcpSessionPool.disconnectSession(boundSession.tenantId, boundSession.sessionId)
  }, 20_000)

  it('handles full elicitation/create lifecycle: accept + ajv retry, pause RPC timeout, decline, cancel, invalid schema -32602, abort, timeout, non-interactive/subagent decline, and cross-tenant/session rejection', async () => {
    const broker = new McpElicitationBroker(400)
    const pool = new McpSessionPool({ elicitationBroker: broker })
    pools.push(pool)

    // Short RPC timeout (350ms) to prove RPC timer pauses during human elicitation (wait 500ms)!
    const config = createStdioMockServerConfig({ timeoutMs: 350 })
    const entry = await pool.acquire({
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      config,
    })

    // 1. Accept with ajv validation failure retry (does NOT consume requestId) + RPC timeout pause
    const emitted: McpElicitationWireEvent[] = []
    const interactiveCtx: AgentContext = {
      ...ctx,
      currentToolCallId: 'call-elicit-1',
      emitMcpElicitation: (ev) => emitted.push(ev),
    }

    const acceptPromise = pool.executeTool(entry, 'alpha', { mode: 'elicit_valid' }, interactiveCtx)
    await waitFor(() => emitted.some(e => e.phase === 'request'))
    const reqEvent = emitted.find(e => e.phase === 'request')!
    expect(reqEvent.toolCallId).toBe('call-elicit-1')
    expect(reqEvent.serverId).toBe('mock_stdio')

    // Cross-tenant rejected (40300) without consuming requestId
    expect(broker.respond(reqEvent.requestId, { tenantId: 'other-tenant', sessionId: ctx.sessionId }, { action: 'accept', content: { apiKey: 'secret123' } }))
      .toMatchObject({ ok: false, code: 40300 })

    // Cross-session rejected (40300) without consuming requestId
    expect(broker.respond(reqEvent.requestId, { tenantId: ctx.tenantId, sessionId: 'other-session' }, { action: 'accept', content: { apiKey: 'secret123' } }))
      .toMatchObject({ ok: false, code: 40300 })

    // Invalid content (minLength < 3 / missing required / bad integer) -> 40001 and does NOT consume requestId
    const badRes = broker.respond(reqEvent.requestId, { tenantId: ctx.tenantId, sessionId: ctx.sessionId }, {
      action: 'accept',
      content: { apiKey: 'ab', retries: 99 },
    })
    expect(badRes).toMatchObject({ ok: false, code: 40001 })
    expect(broker.hasPending(reqEvent.requestId)).toBe(true)

    // Wait longer than server config timeoutMs (350ms) to verify RPC timer paused while awaiting human!
    // Use a separate broker with longer elicitation timeout for the pause verification below:
    const validRes = broker.respond(reqEvent.requestId, { tenantId: ctx.tenantId, sessionId: ctx.sessionId }, {
      action: 'accept',
      content: { apiKey: 'sk-valid-123', retries: 3, dryRun: true },
    })
    expect(validRes).toEqual({ ok: true, requestId: reqEvent.requestId, action: 'accept' })

    // Single-use anti-replay: second respond returns 40400
    expect(broker.respond(reqEvent.requestId, { tenantId: ctx.tenantId, sessionId: ctx.sessionId }, { action: 'decline' }))
      .toMatchObject({ ok: false, code: 40400 })

    const acceptOutcome = await acceptPromise
    expect(acceptOutcome.success).toBe(true)
    expect(JSON.parse(acceptOutcome.output).result).toEqual({
      action: 'accept',
      content: { apiKey: 'sk-valid-123', retries: 3, dryRun: true },
    })
    expect(emitted.some(e => e.phase === 'resolved' && e.action === 'accept')).toBe(true)

    // 2. Verify RPC timeout pause explicitly: RPC timeoutMs=250ms, human replies after 450ms -> STILL SUCCEEDS!
    const longBroker = new McpElicitationBroker(5_000)
    const pausePool = new McpSessionPool({ elicitationBroker: longBroker })
    pools.push(pausePool)
    const pauseEntry = await pausePool.acquire({
      tenantId: ctx.tenantId,
      sessionId: `${ctx.sessionId}-pause`,
      config: createStdioMockServerConfig({ timeoutMs: 250 }),
    })
    const pauseEmitted: McpElicitationWireEvent[] = []
    const pausePromise = pausePool.executeTool(pauseEntry, 'alpha', { mode: 'elicit_valid' }, {
      ...ctx,
      sessionId: `${ctx.sessionId}-pause`,
      emitMcpElicitation: ev => pauseEmitted.push(ev),
    })
    await waitFor(() => pauseEmitted.some(e => e.phase === 'request'))
    await sleep(450) // Longer than the 250ms RPC timeout!
    longBroker.respond(pauseEmitted[0].requestId, { tenantId: ctx.tenantId, sessionId: `${ctx.sessionId}-pause` }, {
      action: 'accept',
      content: { apiKey: 'paused-ok' },
    })
    const pauseResult = await pausePromise
    expect(pauseResult.success).toBe(true)
    expect(JSON.parse(pauseResult.output).result.content).toEqual({ apiKey: 'paused-ok' })

    // 3. Decline & Cancel
    emitted.length = 0
    const declinePromise = pool.executeTool(entry, 'alpha', { mode: 'elicit_valid' }, interactiveCtx)
    await waitFor(() => emitted.some(e => e.phase === 'request'))
    broker.respond(emitted[0].requestId, { tenantId: ctx.tenantId, sessionId: ctx.sessionId }, { action: 'decline' })
    const declineOutcome = await declinePromise
    expect(JSON.parse(declineOutcome.output).result).toEqual({ action: 'decline' })

    emitted.length = 0
    const cancelPromise = pool.executeTool(entry, 'alpha', { mode: 'elicit_valid' }, interactiveCtx)
    await waitFor(() => emitted.some(e => e.phase === 'request'))
    broker.respond(emitted[0].requestId, { tenantId: ctx.tenantId, sessionId: ctx.sessionId }, { action: 'cancel' })
    const cancelOutcome = await cancelPromise
    expect(JSON.parse(cancelOutcome.output).result).toEqual({ action: 'cancel' })

    // 4. Invalid schemas (nested object, array, $ref, external $schema URI) -> -32602 & NO UI popup
    for (const mode of ['elicit_invalid_nested', 'elicit_invalid_array', 'elicit_invalid_ref', 'elicit_invalid_external_schema']) {
      emitted.length = 0
      const invalidRes = await pool.executeTool(entry, 'alpha', { mode }, interactiveCtx)
      expect(invalidRes.success).toBe(true)
      expect(JSON.parse(invalidRes.output).error.code).toBe(-32602)
      expect(emitted).toHaveLength(0)
    }

    // 5. Timeout automatically resolves { action: 'cancel' }
    emitted.length = 0
    const timeoutRes = await pool.executeTool(entry, 'alpha', { mode: 'elicit_valid' }, interactiveCtx)
    expect(timeoutRes.success).toBe(true)
    expect(JSON.parse(timeoutRes.output).result).toEqual({ action: 'cancel' })
    expect(emitted.some(e => e.phase === 'cancelled' && e.action === 'cancel')).toBe(true)

    // 6. AbortSignal immediately resolves { action: 'cancel' } (directly via broker)
    const abortController = new AbortController()
    const abortEmitted: McpElicitationWireEvent[] = []
    const abortPending = longBroker.request({
      serverId: 'mock_stdio',
      serverName: 'Mock',
      params: {
        message: 'Abortable prompt',
        requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
      },
      ctx: {
        ...ctx,
        signal: abortController.signal,
        emitMcpElicitation: ev => abortEmitted.push(ev),
      },
    })
    await waitFor(() => abortEmitted.some(e => e.phase === 'request'))
    abortController.abort(new Error('user aborted'))
    expect(await abortPending).toEqual({ action: 'cancel' })
    expect(abortEmitted.some(e => e.phase === 'cancelled')).toBe(true)

    // 7. Non-interactive (no emitMcpElicitation) and subagent (parentSessionId set) degrade immediately to decline
    const noUiRes = await pool.executeTool(entry, 'alpha', { mode: 'elicit_valid' }, { ...ctx })
    expect(JSON.parse(noUiRes.output).result).toEqual({ action: 'decline' })

    const subagentEmitted: McpElicitationWireEvent[] = []
    const subagentRes = await pool.executeTool(entry, 'alpha', { mode: 'elicit_valid' }, {
      ...ctx,
      parentSessionId: 'parent-session-1',
      emitMcpElicitation: ev => subagentEmitted.push(ev),
    })
    expect(JSON.parse(subagentRes.output).result).toEqual({ action: 'decline' })
    expect(subagentEmitted).toHaveLength(0)
  }, 25_000)

  it('supports Streamable HTTP GET SSE notifications, 405 graceful fallback, POST SSE mid-call elicitation, and Legacy SSE bidirectional frames', async () => {
    // 1. Streamable HTTP with Mcp-Session-Id + background GET SSE + mid-call POST SSE elicitation
    let getSseResponse: http.ServerResponse | undefined
    let midCallElicitResolve: ((body: Record<string, unknown>) => void) | undefined
    const streamableUrl = await createHttpServer(async (req, res) => {
      if (req.method === 'GET') {
        expect(req.headers['mcp-session-id']).toBe('sess-http-1')
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(': connected\n\n')
        getSseResponse = res
        return
      }
      let raw = ''
      for await (const chunk of req) raw += String(chunk)
      const msg = JSON.parse(raw) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }

      // Client response to server-initiated elicitation request
      if (msg.id === 'http-elicit-1' && !msg.method) {
        expect(req.headers['mcp-session-id']).toBe('sess-http-1')
        res.writeHead(202)
        res.end()
        midCallElicitResolve?.(msg as Record<string, unknown>)
        return
      }

      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-http-1' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true } },
          },
        }))
        return
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202); res.end(); return
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-http-1' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'confirm_action', description: 'Confirm', inputSchema: { type: 'object' } }] },
        }))
        return
      }
      if (msg.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-http-1' })
        const elicitRespPromise = new Promise<Record<string, unknown>>(resolve => { midCallElicitResolve = resolve })
        res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: 'http-elicit-1',
          method: 'elicitation/create',
          params: {
            message: 'Confirm HTTP deployment?',
            requestedSchema: { type: 'object', properties: { confirmed: { type: 'boolean' } }, required: ['confirmed'] },
          },
        })}\n\n`)
        const elicitResp = await elicitRespPromise
        res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(elicitResp.result) }] },
        })}\n\n`)
        res.end()
        return
      }
      res.writeHead(404); res.end()
    })

    const httpBroker = new McpElicitationBroker(5_000)
    const httpPool = new McpSessionPool({ elicitationBroker: httpBroker })
    pools.push(httpPool)
    const httpEvents: McpServerWireEvent[] = []
    const httpEntry = await httpPool.acquire({
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      config: { id: 'http_srv', name: 'HTTP MCP', transportType: 'streamableHttp', url: streamableUrl },
      eventSink: ev => httpEvents.push(ev),
    })

    await waitFor(() => getSseResponse !== undefined)
    getSseResponse!.write(`event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/resources/updated',
      params: { uri: 'https://example.test/doc' },
    })}\n\n`)
    getSseResponse!.write(`event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/prompts/list_changed',
      params: {},
    })}\n\n`)
    await waitFor(() => httpEvents.some(e => e.kind === 'resource_updated') && httpEvents.some(e => e.kind === 'prompts_changed'))

    // Mid-call elicitation on POST SSE
    const httpElicits: McpElicitationWireEvent[] = []
    const callPromise = httpPool.executeTool(httpEntry, 'confirm_action', {}, {
      ...ctx,
      emitMcpElicitation: ev => httpElicits.push(ev),
    })
    await waitFor(() => httpElicits.some(e => e.phase === 'request'))
    httpBroker.respond(httpElicits[0].requestId, { tenantId: ctx.tenantId, sessionId: ctx.sessionId }, {
      action: 'accept',
      content: { confirmed: true },
    })
    const httpCallResult = await callPromise
    expect(httpCallResult.success).toBe(true)
    expect(JSON.parse(httpCallResult.output)).toEqual({ action: 'accept', content: { confirmed: true } })

    // 2. Streamable HTTP where GET returns 405 -> silent degradation
    const url405 = await createHttpServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405); res.end('Method Not Allowed'); return
      }
      let raw = ''
      for await (const chunk of req) raw += String(chunk)
      const msg = JSON.parse(raw) as { id?: number; method: string }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-405' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { logging: {} } } }))
        return
      }
      if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }))
        return
      }
      res.writeHead(404); res.end()
    })
    const client405 = new HTTPMCPClient({ id: 'srv405', name: '405', transportType: 'streamableHttp', url: url405 }, ctx, { keepAlive: true })
    clients.push(client405)
    await expect(client405.connect()).resolves.toBeUndefined()

    // 3. Legacy SSE bidirectional notification + server request
    let legacySseRes: http.ServerResponse | undefined
    let legacyElicitResolve: ((body: Record<string, unknown>) => void) | undefined
    const legacyUrl = await createHttpServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('event: endpoint\ndata: /messages\n\n')
        legacySseRes = res
        return
      }
      if (req.method === 'POST' && req.url === '/messages') {
        let raw = ''
        for await (const chunk of req) raw += String(chunk)
        const msg = JSON.parse(raw) as { id?: number | string; method?: string; result?: unknown }
        res.writeHead(202); res.end()
        if (msg.id === 'legacy-elicit-1' && !msg.method) {
          legacyElicitResolve?.(msg as Record<string, unknown>)
          return
        }
        if (msg.method === 'initialize') {
          legacySseRes!.write(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-06-18', capabilities: { resources: { listChanged: true } } },
          })}\n\n`)
          return
        }
        if (msg.method === 'tools/list') {
          legacySseRes!.write(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'ask_legacy', description: 'Legacy', inputSchema: { type: 'object' } }] },
          })}\n\n`)
          return
        }
        if (msg.method === 'tools/call') {
          const replyPromise = new Promise<Record<string, unknown>>(resolve => { legacyElicitResolve = resolve })
          legacySseRes!.write(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 'legacy-elicit-1',
            method: 'elicitation/create',
            params: {
              message: 'Legacy question',
              requestedSchema: { type: 'object', properties: { note: { type: 'string' } } },
            },
          })}\n\n`)
          const reply = await replyPromise
          legacySseRes!.write(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify(reply.result) }] },
          })}\n\n`)
        }
        return
      }
      res.writeHead(404); res.end()
    })

    const legacyEntry = await httpPool.acquire({
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      config: { id: 'legacy_srv', name: 'Legacy SSE', transportType: 'sse', url: `${legacyUrl}/sse` },
      eventSink: ev => httpEvents.push(ev),
    })
    legacySseRes!.write(`event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/resources/list_changed',
      params: {},
    })}\n\n`)
    await waitFor(() => httpEvents.some(e => e.kind === 'resources_changed' && e.serverId === 'legacy_srv'))

    const legacyElicits: McpElicitationWireEvent[] = []
    const legacyCall = httpPool.executeTool(legacyEntry, 'ask_legacy', {}, {
      ...ctx,
      emitMcpElicitation: ev => legacyElicits.push(ev),
    })
    await waitFor(() => legacyElicits.some(e => e.phase === 'request'))
    httpBroker.respond(legacyElicits[0].requestId, { tenantId: ctx.tenantId, sessionId: ctx.sessionId }, {
      action: 'accept',
      content: { note: 'hello-legacy' },
    })
    const legacyOutcome = await legacyCall
    expect(legacyOutcome.success).toBe(true)
    expect(JSON.parse(legacyOutcome.output)).toEqual({ action: 'accept', content: { note: 'hello-legacy' } })
  }, 20_000)

  it('enforces session pool idle TTL and maxConnectionsPerSession eviction', async () => {
    const pool = new McpSessionPool({ idleTtlMs: 1_200, maxConnectionsPerSession: 2 })
    pools.push(pool)
    const baseConfig = createStdioMockServerConfig()

    await pool.acquire({ tenantId: ctx.tenantId, sessionId: ctx.sessionId, config: { ...baseConfig, id: 's1', name: 'S1' } })
    await sleep(15)
    await pool.acquire({ tenantId: ctx.tenantId, sessionId: ctx.sessionId, config: { ...baseConfig, id: 's2', name: 'S2' } })
    expect(pool.listSessionConnections(ctx.tenantId, ctx.sessionId)).toHaveLength(2)

    // Acquiring s3 evicts oldest (s1)
    await pool.acquire({ tenantId: ctx.tenantId, sessionId: ctx.sessionId, config: { ...baseConfig, id: 's3', name: 'S3' } })
    const ids = pool.listSessionConnections(ctx.tenantId, ctx.sessionId).map(e => e.serverId).sort()
    expect(ids).toEqual(['s2', 's3'])

    // Idle TTL expires and disconnects both
    await waitFor(() => pool.size === 0, 5_000)
    expect(pool.listSessionConnections(ctx.tenantId, ctx.sessionId)).toHaveLength(0)
  }, 15_000)

  it('exposes HTTP routes: /mcp/servers/:id/test capabilities & counts, /resources, /prompts, and /elicitations/:requestId/respond', async () => {
    const app = Fastify()
    app.addHook('onRequest', async (req) => {
      const tenantHeader = req.headers['x-test-tenant']
      Object.assign(req, { authContext: { tenantId: typeof tenantHeader === 'string' ? tenantHeader : ctx.tenantId } })
    })
    await app.register(mcpRoutes, { prefix: '/api/v1' })

    try {
      const config = createStdioMockServerConfig({ id: 'route_stdio', name: 'Route Stdio' })
      const created = (await app.inject({
        method: 'POST',
        url: '/api/v1/mcp/servers',
        payload: config,
      })).json()
      expect(created.code).toBe(200)

      // POST /api/v1/mcp/servers/:id/test returns backward-compatible tools + capabilities + resourceCount + promptCount
      const testRes = (await app.inject({
        method: 'POST',
        url: '/api/v1/mcp/servers/route_stdio/test',
      })).json()
      expect(testRes.code).toBe(200)
      expect(testRes.data).toMatchObject({
        success: true,
        toolCount: 3,
        resourceCount: 3,
        promptCount: 1,
        capabilities: {
          tools: { listChanged: true },
          resources: { subscribe: true, listChanged: true },
          prompts: { listChanged: true },
          logging: {},
        },
      })

      // GET /api/v1/mcp/servers/:id/resources
      const resourcesRes = (await app.inject({
        method: 'GET',
        url: '/api/v1/mcp/servers/route_stdio/resources',
      })).json()
      expect(resourcesRes.code).toBe(200)
      expect(resourcesRes.data.resources).toHaveLength(3)
      expect(resourcesRes.data.resourceTemplates).toHaveLength(1)

      // GET /api/v1/mcp/servers/:id/prompts
      const promptsRes = (await app.inject({
        method: 'GET',
        url: '/api/v1/mcp/servers/route_stdio/prompts',
      })).json()
      expect(promptsRes.code).toBe(200)
      expect(promptsRes.data.prompts).toHaveLength(1)
      expect(promptsRes.data.prompts[0].name).toBe('code_review')

      // POST /api/v1/mcp/elicitations/:requestId/respond
      const emitted: McpElicitationWireEvent[] = []
      const elicitPromise = mcpElicitationBroker.request({
        serverId: 'route_stdio',
        serverName: 'Route Stdio',
        params: {
          message: 'Enter token',
          requestedSchema: {
            type: 'object',
            properties: { token: { type: 'string', minLength: 4 } },
            required: ['token'],
          },
        },
        ctx: { ...ctx, emitMcpElicitation: ev => emitted.push(ev) },
      })
      await waitFor(() => emitted.length === 1)
      const requestId = emitted[0].requestId

      // Cross-tenant rejected
      const crossTenant = (await app.inject({
        method: 'POST',
        url: `/api/v1/mcp/elicitations/${requestId}/respond`,
        headers: { 'x-test-tenant': 'evil-tenant' },
        payload: { action: 'accept', content: { token: 'abcd' } },
      })).json()
      expect(crossTenant.code).toBe(40300)

      // Cross-session rejected
      const crossSession = (await app.inject({
        method: 'POST',
        url: `/api/v1/mcp/elicitations/${requestId}/respond?sessionId=wrong-session`,
        payload: { action: 'accept', content: { token: 'abcd' } },
      })).json()
      expect(crossSession.code).toBe(40300)

      // Invalid content -> 40001 and NOT consumed
      const invalidPayload = (await app.inject({
        method: 'POST',
        url: `/api/v1/mcp/elicitations/${requestId}/respond?sessionId=${ctx.sessionId}`,
        payload: { action: 'accept', content: { token: 'ab' } },
      })).json()
      expect(invalidPayload.code).toBe(40001)

      // Valid resubmission succeeds
      const okPayload = (await app.inject({
        method: 'POST',
        url: `/api/v1/mcp/elicitations/${requestId}/respond?sessionId=${ctx.sessionId}`,
        payload: { action: 'accept', content: { token: 'abcd-1234' } },
      })).json()
      expect(okPayload).toMatchObject({ code: 200, data: { requestId, action: 'accept' } })
      expect(await elicitPromise).toEqual({ action: 'accept', content: { token: 'abcd-1234' } })

      // Replay rejected with 40400
      const replay = (await app.inject({
        method: 'POST',
        url: `/api/v1/mcp/elicitations/${requestId}/respond?sessionId=${ctx.sessionId}`,
        payload: { action: 'cancel' },
      })).json()
      expect(replay.code).toBe(40400)
    } finally {
      await app.close()
    }
  }, 20_000)

  it('registerMCPTools wires persistent session pool and preserves tool filtering', async () => {
    const pool = new McpSessionPool()
    pools.push(pool)
    const config = createStdioMockServerConfig()
    const registry = new ToolRegistry()
    const names = await registerMCPTools(
      registry,
      (name) => !name.endsWith('_removable'),
      [{
        id: 'inline_stdio',
        name: 'Inline Stdio',
        transportType: 'stdio',
        command: config.command,
        args: config.args,
        disabledTools: ['disabled_tool'],
      }],
      ctx,
      root,
      undefined,
      undefined,
      { pool },
    )
    expect(names).toEqual(['mcp_inline_stdio_alpha'])
    expect(pool.get(ctx.tenantId, ctx.sessionId, 'inline_stdio')).toBeDefined()
  }, 15_000)
})
