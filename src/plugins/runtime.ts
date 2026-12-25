import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { stopCommandProcessTree } from '../core/command-jobs/process-tree.js'
import {
  buildSandboxedExtensionEnv,
  defaultSensitiveDenyReadPaths,
  resolveExtensionFsMode,
  resolveExtensionNetworkPolicy,
  resolveWorkspaceSandboxCache,
} from '../core/sandbox/extension-policy.js'
import { resolveActiveSandboxAdapter } from '../core/sandbox/registry.js'
import type { SandboxedProcessHandle, SandboxProxyEndpoint } from '../core/sandbox/types.js'
import { validatePluginPath } from './service.js'
import { validatePluginArguments } from './schema.js'
import { nodePluginSdk } from './node-sdk.js'
import { runDeclarativeHttpTool } from './http-tool-runner.js'
import { pluginWorkerPool } from './worker-pool.js'
import { PluginError, type PluginArtifact, type PluginRunOptions, type PluginRunResult, type PluginSnapshot } from './types.js'

const DEFAULT_PLUGIN_TIMEOUT_MS = 30_000
const DEFAULT_PLUGIN_MAX_WALL_MS = 300_000
function envLimit(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback
}
function object(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)) }
function limit(value: number | undefined, fallback = 0): number {
  const result = value ?? fallback
  if (!Number.isSafeInteger(result) || result < 0) throw new PluginError('PLUGIN_LIMIT', '插件运行限额无效')
  return result
}
/** Only materialize the result line, never all preceding stdout diagnostics. */
function lastJsonLine(filename: string): string {
  const fd = fs.openSync(filename, 'r'), buffer = Buffer.allocUnsafe(64 * 1024)
  try {
    let position = fs.fstatSync(fd).size, end = -1, start = 0, found = false
    while (position > 0 && !found) {
      const size = Math.min(buffer.length, position); position -= size
      fs.readSync(fd, buffer, 0, size, position)
      for (let index = size - 1; index >= 0; index--) {
        const byte = buffer[index]
        if (end < 0) {
          if (byte === 10 || byte === 13 || byte === 32 || byte === 9) continue
          end = position + index + 1
        }
        if (byte === 10) { start = position + index + 1; found = true; break }
      }
    }
    if (end < 0) return ''
    const result = Buffer.allocUnsafe(end - start)
    let read = 0
    while (read < result.length) { const count = fs.readSync(fd, result, read, result.length - read, start + read); if (!count) break; read += count }
    return result.subarray(0, read).toString('utf8').trim()
  } finally { fs.closeSync(fd) }
}
/** Diagnostics are a bounded preview, not an execution limit. */
function stderrPreview(filename: string): { stderr: string; stderrTruncated?: true } {
  const fd = fs.openSync(filename, 'r')
  try {
    const size = fs.fstatSync(fd).size, length = Math.min(size, 64 * 1024), buffer = Buffer.allocUnsafe(length)
    fs.readSync(fd, buffer, 0, length, size - length)
    return { stderr: buffer.toString('utf8'), ...(size > length ? { stderrTruncated: true as const } : {}) }
  } finally { fs.closeSync(fd) }
}
interface CapabilitySocketServer {
  endpoint: string
  token: string
  proxyEndpoint?: SandboxProxyEndpoint
  onMessage(handler: (message: unknown) => void): void
  onDisconnect(handler: () => void): void
  isConnected(): boolean
  send(message: unknown, callback?: (error?: Error | null) => void): void
  close(): void
}

async function createCapabilitySocketServer(): Promise<CapabilitySocketServer> {
  const id = crypto.randomUUID()
  const token = crypto.randomBytes(32).toString('hex')
  const isWindows = process.platform === 'win32'
  const endpoint = isWindows
    ? `\\\\.\\pipe\\aether-plug-cap-${id}`
    : path.join(os.tmpdir(), `aether-plug-cap-${id}.sock`)

  let activeSocket: net.Socket | undefined
  let authenticated = false
  let buffer = ''
  let messageHandler: ((message: unknown) => void) | undefined
  let disconnectHandler: (() => void) | undefined

  const server = net.createServer(socket => {
    if (activeSocket) {
      socket.destroy()
      return
    }
    activeSocket = socket
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let parsed: unknown
        try { parsed = JSON.parse(line) } catch { socket.destroy(); return }
        if (!authenticated) {
          const auth = parsed as { aetherCapabilityAuth?: unknown; token?: unknown }
          if (auth?.aetherCapabilityAuth !== 1 || typeof auth.token !== 'string' || auth.token.length !== token.length
            || !crypto.timingSafeEqual(Buffer.from(auth.token), Buffer.from(token))) {
            socket.destroy()
            return
          }
          authenticated = true
          continue
        }
        messageHandler?.(parsed)
      }
    })
    socket.once('close', () => {
      if (activeSocket === socket) activeSocket = undefined
      authenticated = false
      disconnectHandler?.()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      if (!isWindows) {
        try {
          fs.chmodSync(endpoint, 0o600)
        } catch (err) {
          console.warn('[plugins] Failed to restrict capability socket permissions:', err)
        }
      }
      resolve()
    })
  })

  return {
    endpoint,
    token,
    proxyEndpoint: isWindows ? undefined : { kind: 'uds', path: endpoint },
    onMessage(handler) { messageHandler = handler },
    onDisconnect(handler) { disconnectHandler = handler },
    isConnected() { return Boolean(activeSocket && authenticated && !activeSocket.destroyed) },
    send(message, callback) {
      if (!activeSocket || !authenticated || activeSocket.destroyed) {
        callback?.(new Error('Capability socket disconnected'))
        return
      }
      activeSocket.write(JSON.stringify(message) + '\n', err => callback?.(err))
    },
    close() {
      try { activeSocket?.destroy() } catch {}
      try { server.close() } catch {}
      if (!isWindows) {
        try { if (fs.existsSync(endpoint)) fs.unlinkSync(endpoint) } catch {}
      }
    },
  }
}

function minimalEnvironment(options: PluginRunOptions, capEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const securityMode = options.securityMode ?? 'standard'
  const workspaceRoot = options.hostContext?.workspacePath ?? undefined
  const cacheLayout = (options.sandbox?.reuseWorkspaceCache && workspaceRoot)
    ? resolveWorkspaceSandboxCache({
        kind: 'plugin',
        workspaceRoot,
        readOnly: resolveExtensionFsMode('plugin', securityMode, options.sandbox) === 'read-only',
      })
    : undefined
  const built = buildSandboxedExtensionEnv({
    kind: 'plugin',
    mode: securityMode,
    cacheLayout,
    envAllowlist: options.sandbox?.envAllowlist,
    envOverrides: options.sandbox?.envOverrides,
    preserveElectronNode: true,
  })
  // Host-owned one-time capability socket credentials are injected directly (and immediately
  // deleted by nodePluginSdk before user plugin code runs), keeping user envAllowlist strict.
  if (capEnv) {
    Object.assign(built.env, capEnv)
  }
  return built.env
}
function parseArtifacts(value: unknown): PluginArtifact[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginError('PLUGIN_ARTIFACTS', '插件产物列表无效')
  return value.map(item => {
    if (!object(item) || Object.keys(item).some(key => !['path', 'content', 'encoding'].includes(key)) || typeof item.path !== 'string' || typeof item.content !== 'string' || item.encoding !== undefined && !['utf8', 'base64'].includes(String(item.encoding))) throw new PluginError('PLUGIN_ARTIFACTS', '插件产物格式无效')
    validatePluginPath(item.path)
    const encoding = item.encoding as PluginArtifact['encoding']
    if (encoding === 'base64' && (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.content))) throw new PluginError('PLUGIN_ARTIFACTS', '插件产物 Base64 无效')
    return { path: item.path, content: item.content, ...(encoding === undefined ? {} : { encoding }) }
  })
}

/** Only the documented error envelope is a failure; result values remain arbitrary business data. */
function reportedError(value: unknown): string | undefined {
  if (!object(value) || Object.hasOwn(value, 'result') || !Object.hasOwn(value, 'error')) return undefined
  const error = value.error
  if (typeof error === 'string') return (error || '插件报告错误').slice(0, 4000)
  if (object(error) && typeof error.message === 'string') {
    const code = typeof error.code === 'string' || typeof error.code === 'number' ? '[' + String(error.code).slice(0, 128) + '] ' : ''
    return (code + (error.message || '插件报告错误')).slice(0, 4000)
  }
  return undefined
}

const ALLOWED_NODE_ENTRY_RE = /\.(?:mjs|ts|mts)$/i

/** A cancellable process boundary, not an operating-system filesystem or network sandbox. */
export async function runPlugin(snapshot: PluginSnapshot, toolName: string, args: unknown, options: PluginRunOptions = {}): Promise<PluginRunResult> {
  const tool = snapshot.manifest.tools.find(item => item.name === toolName)
  if (!tool) throw new PluginError('PLUGIN_TOOL', '插件工具不存在', 404)
  if (tool.kind === 'http') {
    return runDeclarativeHttpTool(snapshot, tool, args, options)
  }
  if (!tool.entry) throw new PluginError('PLUGIN_ENTRY', 'Node 插件工具缺少 entry 入口文件')
  validatePluginPath(tool.entry)
  const entry = path.resolve(snapshot.directory, tool.entry)
  if (!entry.startsWith(path.resolve(snapshot.directory) + path.sep) || !ALLOWED_NODE_ENTRY_RE.test(entry)) throw new PluginError('PLUGIN_ENTRY', '插件入口越界或扩展名不受支持')
  if (fs.lstatSync(entry).isSymbolicLink() || !fs.statSync(entry).isFile()) throw new PluginError('PLUGIN_ENTRY', '插件入口不是普通文件')
  if (options.signal?.aborted) throw new PluginError('PLUGIN_CANCELLED', '插件运行已取消', 409)
  const executionMode = tool.executionMode ?? snapshot.manifest.executionMode ?? 'ephemeral'
  if (executionMode === 'persistent' && process.env.AETHER_PLUGIN_WORKER_POOL !== '0') {
    let serialized: string
    try { serialized = JSON.stringify({ tool: toolName, args }) + '\n' }
    catch { throw new PluginError('PLUGIN_INPUT', '插件输入必须是 JSON') }
    const maxIn = limit(options.maxInputBytes, envLimit('AETHER_PLUGIN_MAX_INPUT_BYTES', 0))
    if (maxIn && Buffer.byteLength(serialized) > maxIn) throw new PluginError('PLUGIN_INPUT_LIMIT', '插件输入超过调用方设置的大小限制')
    validatePluginArguments(tool.inputSchema, JSON.parse(serialized).args)
    try {
      const targetTool = tool.exportName ?? toolName
      return await pluginWorkerPool.invoke(snapshot, entry, targetTool, JSON.parse(serialized).args, options)
    } catch (error) {
      if (!(error instanceof PluginError) || error.code !== 'PLUGIN_WORKER_UNSUPPORTED') throw error
    }
  }
  const explicitTimeout = options.timeoutMs !== undefined
  const timeoutMs = limit(options.timeoutMs, envLimit('AETHER_PLUGIN_TIMEOUT_MS', DEFAULT_PLUGIN_TIMEOUT_MS))
  const maxWallMs = explicitTimeout ? timeoutMs : Math.max(timeoutMs, envLimit('AETHER_PLUGIN_MAX_WALL_MS', DEFAULT_PLUGIN_MAX_WALL_MS))
  const maxInputBytes = limit(options.maxInputBytes, envLimit('AETHER_PLUGIN_MAX_INPUT_BYTES', 0))
  const maxOutputBytes = limit(options.maxOutputBytes, envLimit('AETHER_PLUGIN_MAX_OUTPUT_BYTES', 0))
  const maxStderrBytes = limit(options.maxStderrBytes, envLimit('AETHER_PLUGIN_MAX_STDERR_BYTES', 0))
  const maxMemoryMb = limit(options.maxMemoryMb)
  let input: string
  try { input = JSON.stringify({ tool: toolName, args }) + '\n' }
  catch { throw new PluginError('PLUGIN_INPUT', '插件输入必须是 JSON') }
  if (maxInputBytes && Buffer.byteLength(input) > maxInputBytes) throw new PluginError('PLUGIN_INPUT_LIMIT', '插件输入超过调用方设置的大小限制')
  // Validate exactly the JSON bytes the child receives, without coercion, defaults or mutation.
  validatePluginArguments(tool.inputSchema, JSON.parse(input).args)
  const outputRoot = path.dirname(path.resolve(snapshot.directory))
  const spool = fs.mkdtempSync(path.join(outputRoot, '.plugin-output-'))
  const stdoutFile = path.join(spool, 'stdout'), stderrFile = path.join(spool, 'stderr')
  const startedAt = Date.now()
  const securityMode = options.securityMode ?? 'standard'
  const wantsOsSandbox = securityMode === 'safe' || Boolean(options.sandbox && options.sandbox.fsMode !== 'none')
  const resolvedSandbox = wantsOsSandbox ? await resolveActiveSandboxAdapter() : undefined
  const useOsSandbox = Boolean(wantsOsSandbox && resolvedSandbox?.adapter)
  const useSocketTransport = Boolean(options.capability) && (useOsSandbox || options.capabilityTransport === 'socket')
  const capSocketServer = useSocketTransport ? await createCapabilitySocketServer() : undefined
  let sandboxHandle: SandboxedProcessHandle | undefined
  try {
    const sdk = ['--import', 'data:text/javascript;base64,' + Buffer.from(nodePluginSdk({ ...options.hostContext, sessionId: options.hostContext?.sessionId ?? null,
      workspacePath: options.hostContext?.workspacePath ?? null, pluginId: snapshot.id, revision: snapshot.revision })).toString('base64')]
    const nodeArgs = [...(maxMemoryMb ? [`--max-old-space-size=${maxMemoryMb}`] : []), '--disable-proto=throw', '--no-addons', ...sdk, entry]
    const childEnv = minimalEnvironment(options, capSocketServer ? {
      AETHER_PLUGIN_CAP_ENDPOINT: capSocketServer.endpoint,
      AETHER_PLUGIN_CAP_TOKEN: capSocketServer.token,
    } : undefined)
    const childCwd = options.cwd ?? snapshot.directory

    let child: ChildProcess
    if (useOsSandbox && resolvedSandbox?.adapter) {
      const fsMode = resolveExtensionFsMode('plugin', securityMode, options.sandbox)
      const networkDecision = resolveExtensionNetworkPolicy({
        kind: 'plugin',
        securityMode,
        config: options.sandbox,
        proxyEndpoint: capSocketServer?.proxyEndpoint,
      })
      const effectiveNetworkMode = capSocketServer?.proxyEndpoint && networkDecision.effectiveNetworkMode === 'none'
        ? 'proxy-only'
        : networkDecision.effectiveNetworkMode
      const workspacePath = options.hostContext?.workspacePath ?? undefined
      sandboxHandle = await resolvedSandbox.adapter.spawn({
        command: process.execPath,
        args: nodeArgs,
        cwd: childCwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        interactive: true,
        spec: {
          fsMode,
          networkMode: effectiveNetworkMode,
          writableRoots: fsMode === 'workspace-write' && workspacePath ? [workspacePath] : [],
          readableRoots: [snapshot.directory, path.dirname(process.execPath), ...(workspacePath ? [workspacePath] : [])],
          denyReadPaths: defaultSensitiveDenyReadPaths(),
          proxyEndpoint: capSocketServer?.proxyEndpoint ?? networkDecision.proxyEndpoint,
          maxMemoryMb: maxMemoryMb || undefined,
          allowFallback: false,
        },
      })
      child = sandboxHandle.child
    } else {
      child = spawn(process.execPath, nodeArgs, {
        cwd: childCwd, env: childEnv, windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: useSocketTransport ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'ipc'],
      })
    }

    return await new Promise<PluginRunResult>((resolve, reject) => {
      const { stdin: inputStream, stdout: outputStream, stderr: errorStream } = child
      if (!inputStream || !outputStream || !errorStream) { child.kill(); reject(new PluginError('PLUGIN_PIPE', '无法打开插件通信管道')); return }
      const isCapConnected = () => capSocketServer ? capSocketServer.isConnected() : Boolean(child.connected)
      const sendCapMessage = (payload: unknown, cb?: (error?: Error | null) => void) => {
        if (capSocketServer) capSocketServer.send(payload, cb)
        else if (child.connected) child.send(payload as Parameters<typeof child.send>[0], err => cb?.(err))
        else cb?.(new Error('IPC disconnected'))
      }
      const capabilityAbort = new AbortController()
      const capabilitySignal = options.signal ? AbortSignal.any([options.signal, capabilityAbort.signal]) : capabilityAbort.signal
      const pendingCapabilities = new Set<string>()
      const capabilityControllers = new Map<string, AbortController>()
      const eventAcks = new Map<string, { sequence: number; resolve(): void }>()
      let failure: Error | undefined, stopping: Promise<void> | undefined, settled = false
      const counter = (maximum: number, code: string) => {
        let bytes = 0
        return new Transform({ transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length
          callback(maximum && bytes > maximum ? new PluginError(code, '插件输出超过调用方设置的大小限制') : null, chunk)
        } })
      }
      // Pipe through ordinary stream backpressure to disk. Large logs do not build
      // an unbounded Buffer[] in the engine while the plugin is running.
      const outputs = Promise.all([
        pipeline(outputStream, counter(maxOutputBytes, 'PLUGIN_OUTPUT_LIMIT'), fs.createWriteStream(stdoutFile, { flags: 'wx' })),
        pipeline(errorStream, counter(maxStderrBytes, 'PLUGIN_STDERR_LIMIT'), fs.createWriteStream(stderrFile, { flags: 'wx' })),
      ].map(output => output.catch(error => { failure ??= error instanceof Error ? error : new Error('插件输出无法保存'); stop(failure) })))
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let wallTimer: ReturnType<typeof setTimeout> | undefined
      const clearTimers = () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined }
        if (wallTimer) { clearTimeout(wallTimer); wallTimer = undefined }
      }
      const armIdleTimer = () => {
        if (!timeoutMs || settled) return
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          stop(new PluginError('PLUGIN_TIMEOUT', `插件运行超过${explicitTimeout ? '调用方设置的' : '默认空闲'} ${timeoutMs}ms`, 408, { timeoutMs }))
        }, timeoutMs)
      }
      const dispose = () => { clearTimers(); options.signal?.removeEventListener('abort', aborted); capabilityAbort.abort() }
      const finish = async (code: number | null) => {
        if (settled) return
        settled = true; dispose()
        try {
          await outputs; await stopping
          if (failure) throw failure
          const diagnostics = stderrPreview(stderrFile), errors = diagnostics.stderr
          const line = lastJsonLine(stdoutFile)
          let parsed: unknown, validJson = false
          if (line) { try { parsed = JSON.parse(line); validJson = true } catch { /* Exit failures may still carry stderr. */ } }
          const explicitError = reportedError(parsed)
          if (code !== 0) {
            const details = [explicitError, errors ? errors.slice(-4000) : undefined].filter(Boolean).join('\n').slice(0, 4000)
            throw new PluginError('PLUGIN_EXIT', '插件进程退出（' + (code ?? 'signal') + '）' + (details ? ': ' + details : ''))
          }
          if (!line) throw new PluginError('PLUGIN_OUTPUT', '插件没有返回 JSON 结果')
          if (!validJson) throw new PluginError('PLUGIN_OUTPUT', '插件最后一行不是有效 JSON')
          if (explicitError !== undefined) throw new PluginError('PLUGIN_REPORTED_ERROR', '插件报告错误：' + explicitError)
          const envelope = object(parsed) && Object.hasOwn(parsed, 'result') ? parsed : undefined
          resolve({ result: envelope ? envelope.result : parsed, artifacts: envelope ? parseArtifacts(envelope.artifacts) : [],
            ...diagnostics, durationMs: Date.now() - startedAt })
        } catch (error) { reject(error) }
      }
      const stop = (error: Error) => {
        if (settled || stopping) return
        failure = error
        capabilityAbort.abort()
        stopping = (sandboxHandle ? sandboxHandle.terminate() : stopCommandProcessTree(child, startedAt)).catch(cleanup => {
          failure = new PluginError('PLUGIN_CLEANUP', `${error.message}；进程树清理失败：${String(cleanup)}`, 500)
          try { child.kill() } catch { /* The original process may already have exited. */ }
        })
        void stopping.then(() => {
          if (!settled && failure instanceof PluginError && failure.code === 'PLUGIN_CLEANUP') {
            inputStream.destroy(); outputStream.destroy(); errorStream.destroy()
            void finish(child.exitCode)
          }
        })
      }
      const aborted = () => stop(new PluginError('PLUGIN_CANCELLED', '插件运行已取消', 409))
      armIdleTimer()
      if (!explicitTimeout && timeoutMs && maxWallMs > timeoutMs) {
        wallTimer = setTimeout(() => {
          stop(new PluginError('PLUGIN_TIMEOUT', `插件运行超过总时长上限 ${maxWallMs}ms`, 408, { timeoutMs: maxWallMs }))
        }, maxWallMs)
      }
      const touchActivity = () => { if (!explicitTimeout && timeoutMs) armIdleTimer() }
      const handleCapabilityMessage = (message: unknown) => {
        if (!object(message) || message.aetherCapability !== 1) return
        touchActivity()
        if (typeof message.id === 'string' && message.cancel === true) {
          capabilityControllers.get(message.id)?.abort(); return
        }
        if (typeof message.id === 'string' && typeof message.ack === 'number') {
          const ack = eventAcks.get(message.id)
          if (ack?.sequence === message.ack) ack.resolve()
          return
        }
        if (!options.capability || typeof message.id !== 'string' || message.id.length > 32 || typeof message.capability !== 'string'
          || typeof message.method !== 'string' || !object(message.args) || (maxInputBytes > 0 && Buffer.byteLength(JSON.stringify(message)) > maxInputBytes)
          || pendingCapabilities.has(message.id)) {
          stop(new PluginError('PLUGIN_CAPABILITY_REQUEST', '插件宿主请求无效')); return
        }
        const id = message.id; pendingCapabilities.add(id)
        const requestController = new AbortController()
        capabilityControllers.set(id, requestController)
        const requestSignal = AbortSignal.any([capabilitySignal, requestController.signal])
        let sequence = 0
        const request = { capability: message.capability, method: message.method, args: message.args }
        const onEvent: NonNullable<Parameters<NonNullable<PluginRunOptions['capability']>>[2]> = event => new Promise<void>((resolveEvent, rejectEvent) => {
          touchActivity()
          if (requestSignal.aborted || settled || !isCapConnected()) { rejectEvent(new PluginError('PLUGIN_CANCELLED', '流式调用已取消', 409)); return }
          const eventSequence = ++sequence
          const cleanup = () => { eventAcks.delete(id); requestSignal.removeEventListener('abort', onAbort) }
          const fail = () => { cleanup(); rejectEvent(new PluginError('PLUGIN_CANCELLED', '流式调用已取消', 409)) }
          const onAbort = () => fail()
          // At most one outstanding event per request, including asynchronous consumers.
          // Slow consumers apply backpressure; only cancellation or process exit stops them.
          eventAcks.set(id, { sequence: eventSequence, resolve: () => { cleanup(); resolveEvent() } })
          requestSignal.addEventListener('abort', onAbort, { once: true })
          sendCapMessage({ aetherCapability: 1, id, event, sequence: eventSequence }, error => {
            if (error) { requestController.abort(); fail() }
          })
        })
        void Promise.resolve().then(() => options.capability!(request, requestSignal, onEvent))
          .then(result => ({ aetherCapability: 1, id, result }), error => ({ aetherCapability: 1, id, error: error instanceof PluginError ? error.message : '宿主能力调用失败' }))
          .then(result => { if (!settled && isCapConnected()) sendCapMessage(result) })
          .finally(() => { pendingCapabilities.delete(id); capabilityControllers.delete(id); eventAcks.delete(id) })
      }
      if (capSocketServer) {
        capSocketServer.onMessage(handleCapabilityMessage)
        capSocketServer.onDisconnect(() => capabilityAbort.abort())
      } else {
        child.on('message', handleCapabilityMessage)
      }
      child.once('error', error => { failure = error })
      child.once('disconnect', () => capabilityAbort.abort())
      child.once('close', code => { void finish(code) })
      inputStream.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') stop(error) })
      options.signal?.addEventListener('abort', aborted, { once: true })
      if (options.signal?.aborted) aborted()
      inputStream.end(input)
    })
  } finally {
    capSocketServer?.close()
    sandboxHandle?.dispose()
    // Only remove the two files and the empty directory created by this invocation.
    if (path.dirname(spool) !== outputRoot || fs.lstatSync(spool).isSymbolicLink()) throw new Error('Unsafe plugin output cleanup')
    for (const filename of [stdoutFile, stderrFile]) if (fs.existsSync(filename)) fs.unlinkSync(filename)
    if (!fs.readdirSync(spool).length) fs.rmdirSync(spool)
  }
}
