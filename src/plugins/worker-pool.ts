import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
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
import { onPluginChanged } from './change-events.js'
import { nodePluginSdk } from './node-sdk.js'
import { validatePluginPath } from './service.js'
import { PluginError, type PluginArtifact, type PluginRunOptions, type PluginRunResult, type PluginSnapshot } from './types.js'

const MAX_WARM_WORKERS = 6
const WORKER_IDLE_TTL_MS = 60_000
const WORKER_MAX_REQUESTS = 200
const DEFAULT_PLUGIN_TIMEOUT_MS = 30_000
const DEFAULT_PLUGIN_MAX_WALL_MS = 300_000
const STDERR_TAIL_MAX_CHARS = 32 * 1024

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parseArtifacts(value: unknown): PluginArtifact[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginError('PLUGIN_ARTIFACTS', '插件产物列表无效')
  return value.map(item => {
    if (!object(item) || Object.keys(item).some(key => !['path', 'content', 'encoding'].includes(key))
      || typeof item.path !== 'string' || typeof item.content !== 'string'
      || (item.encoding !== undefined && !['utf8', 'base64'].includes(String(item.encoding)))) {
      throw new PluginError('PLUGIN_ARTIFACTS', '插件产物格式无效')
    }
    validatePluginPath(item.path)
    const encoding = item.encoding as PluginArtifact['encoding']
    if (encoding === 'base64' && !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.content)) {
      throw new PluginError('PLUGIN_ARTIFACTS', '插件产物 Base64 无效')
    }
    return { path: item.path, content: item.content, ...(encoding === undefined ? {} : { encoding }) }
  })
}

interface PendingInvocation {
  reqId: string
  options: PluginRunOptions
  startedAt: number
  stderrSnapshotLen: number
  capabilityControllers: Map<string, AbortController>
  eventAcks: Map<string, { sequence: number; resolve(): void }>
  idleTimer?: ReturnType<typeof setTimeout>
  wallTimer?: ReturnType<typeof setTimeout>
  cleanupAbort: () => void
  touchActivity: () => void
  resolve: (result: PluginRunResult) => void
  reject: (error: Error) => void
}

interface WorkerSocketChannel {
  endpoint: string
  token: string
  proxyEndpoint?: SandboxProxyEndpoint
  waitForReady(timeoutMs: number): Promise<void>
  onMessage(handler: (message: unknown) => void): void
  onDisconnect(handler: () => void): void
  isConnected(): boolean
  send(message: unknown, callback?: (error?: Error | null) => void): void
  close(): void
}

async function createWorkerSocketChannel(): Promise<WorkerSocketChannel> {
  const id = crypto.randomUUID()
  const token = crypto.randomBytes(32).toString('hex')
  const isWindows = process.platform === 'win32'
  const endpoint = isWindows
    ? `\\\\.\\pipe\\aether-plug-wrk-${id}`
    : path.join(os.tmpdir(), `aether-plug-wrk-${id}.sock`)

  let activeSocket: net.Socket | undefined
  let authenticated = false
  let buffer = ''
  let messageHandler: ((message: unknown) => void) | undefined
  let disconnectHandler: (() => void) | undefined
  let readyResolve: (() => void) | undefined
  let readyReject: ((err: Error) => void) | undefined
  let readySettled = false
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })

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
          if (!readySettled) {
            readySettled = true
            readyResolve?.()
          }
          continue
        }
        messageHandler?.(parsed)
      }
    })
    socket.once('close', () => {
      if (activeSocket === socket) activeSocket = undefined
      authenticated = false
      if (!readySettled) {
        readySettled = true
        readyReject?.(new Error('Worker socket closed before authentication'))
      }
      disconnectHandler?.()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      if (!isWindows) {
        try { fs.chmodSync(endpoint, 0o600) } catch { /* ignore */ }
      }
      resolve()
    })
  })

  return {
    endpoint,
    token,
    proxyEndpoint: isWindows ? undefined : { kind: 'uds', path: endpoint },
    async waitForReady(timeoutMs: number): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          readyPromise,
          new Promise<void>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Worker handshake timeout')), timeoutMs)
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
    onMessage(handler) { messageHandler = handler },
    onDisconnect(handler) { disconnectHandler = handler },
    isConnected() { return Boolean(activeSocket && authenticated && !activeSocket.destroyed) },
    send(message, callback) {
      if (!activeSocket || !authenticated || activeSocket.destroyed) {
        callback?.(new Error('Worker socket disconnected'))
        return
      }
      activeSocket.write(JSON.stringify(message) + '\n', err => callback?.(err))
    },
    close() {
      if (!readySettled) {
        readySettled = true
        readyReject?.(new Error('Worker socket closed'))
      }
      try { activeSocket?.destroy() } catch { /* ignore */ }
      try { server.close() } catch { /* ignore */ }
      if (!isWindows) {
        try { if (fs.existsSync(endpoint)) fs.unlinkSync(endpoint) } catch { /* ignore */ }
      }
    },
  }
}

class WarmPluginWorker {
  readonly key: string
  readonly tenantId: string
  readonly pluginId: string
  readonly revision: number
  readonly entryPath: string
  private child?: ChildProcess
  private sandboxHandle?: SandboxedProcessHandle
  private channel?: WorkerSocketChannel
  private startedAt = 0
  private requestCount = 0
  private lastUsedAt = Date.now()
  private idleTimer?: ReturnType<typeof setTimeout>
  private stderrBuffer = ''
  private closed = false
  private readyPromise?: Promise<void>
  private inflight = new Map<string, PendingInvocation>()
  private queue: Promise<void> = Promise.resolve()

  constructor(
    key: string,
    private readonly snapshot: PluginSnapshot,
    entryPath: string,
    private readonly initOptions: PluginRunOptions,
    private readonly onEvict: (worker: WarmPluginWorker) => void,
  ) {
    this.key = key
    this.tenantId = snapshot.tenantId
    this.pluginId = snapshot.id
    this.revision = snapshot.revision
    this.entryPath = entryPath
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  get isClosed(): boolean {
    return this.closed
  }

  get lastActivity(): number {
    return this.lastUsedAt
  }

  async ensureStarted(): Promise<void> {
    if (this.closed) throw new PluginError('PLUGIN_WORKER_CLOSED', '插件热进程已关闭')
    if (this.readyPromise) return this.readyPromise
    this.readyPromise = this.startInternal()
    try {
      await this.readyPromise
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  private async startInternal(): Promise<void> {
    const options = this.initOptions
    const securityMode = options.securityMode ?? 'standard'
    const wantsOsSandbox = securityMode === 'safe' || Boolean(options.sandbox && options.sandbox.fsMode !== 'none')
    const resolvedSandbox = wantsOsSandbox ? await resolveActiveSandboxAdapter() : undefined
    const useOsSandbox = Boolean(wantsOsSandbox && resolvedSandbox?.adapter)
    const channel = await createWorkerSocketChannel()
    this.channel = channel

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
    const childEnv: NodeJS.ProcessEnv = {
      ...built.env,
      AETHER_PLUGIN_CAP_ENDPOINT: channel.endpoint,
      AETHER_PLUGIN_CAP_TOKEN: channel.token,
      AETHER_PLUGIN_WORKER_MODE: '1',
    }
    const maxMemoryMb = options.maxMemoryMb && Number.isSafeInteger(options.maxMemoryMb) && options.maxMemoryMb > 0
      ? options.maxMemoryMb
      : 0
    const sdkSource = nodePluginSdk({
      pluginId: this.snapshot.id,
      revision: this.snapshot.revision,
      sessionId: options.hostContext?.sessionId ?? null,
      workspacePath: options.hostContext?.workspacePath ?? null,
    })
    const nodeArgs = [
      ...(maxMemoryMb ? [`--max-old-space-size=${maxMemoryMb}`] : []),
      '--disable-proto=throw',
      '--no-addons',
      '--import',
      'data:text/javascript;base64,' + Buffer.from(sdkSource).toString('base64'),
      this.entryPath,
    ]
    const childCwd = options.cwd ?? this.snapshot.directory
    this.startedAt = Date.now()

    let child: ChildProcess
    if (useOsSandbox && resolvedSandbox?.adapter) {
      const fsMode = resolveExtensionFsMode('plugin', securityMode, options.sandbox)
      const networkDecision = resolveExtensionNetworkPolicy({
        kind: 'plugin',
        securityMode,
        config: options.sandbox,
        proxyEndpoint: channel.proxyEndpoint,
      })
      const effectiveNetworkMode = channel.proxyEndpoint && networkDecision.effectiveNetworkMode === 'none'
        ? 'proxy-only'
        : networkDecision.effectiveNetworkMode
      this.sandboxHandle = await resolvedSandbox.adapter.spawn({
        command: process.execPath,
        args: nodeArgs,
        cwd: childCwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        interactive: true,
        spec: {
          fsMode,
          networkMode: effectiveNetworkMode,
          writableRoots: fsMode === 'workspace-write' && workspaceRoot ? [workspaceRoot] : [],
          readableRoots: [this.snapshot.directory, path.dirname(process.execPath), ...(workspaceRoot ? [workspaceRoot] : [])],
          denyReadPaths: defaultSensitiveDenyReadPaths(),
          proxyEndpoint: channel.proxyEndpoint ?? networkDecision.proxyEndpoint,
          maxMemoryMb: maxMemoryMb || undefined,
          allowFallback: false,
        },
      })
      child = this.sandboxHandle.child
    } else {
      child = spawn(process.execPath, nodeArgs, {
        cwd: childCwd,
        env: childEnv,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    this.child = child

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderrBuffer += chunk
      if (this.stderrBuffer.length > STDERR_TAIL_MAX_CHARS) {
        this.stderrBuffer = this.stderrBuffer.slice(-STDERR_TAIL_MAX_CHARS)
      }
    })
    child.stdout?.resume()

    let workerRegisteredResolve: (() => void) | undefined
    let workerRegisteredReject: ((err: Error) => void) | undefined
    let workerRegistered = false
    const workerReadyPromise = new Promise<void>((resolve, reject) => {
      workerRegisteredResolve = resolve
      workerRegisteredReject = reject
    })

    channel.onMessage(message => {
      if (!object(message)) return
      if (message.aetherWorker === 1 && message.ready === true) {
        if (!workerRegistered) {
          workerRegistered = true
          workerRegisteredResolve?.()
        }
        return
      }
      if (message.aetherWorker === 1 && typeof message.reqId === 'string') {
        this.handleWorkerResponse(message)
        return
      }
      if (message.aetherCapability === 1) {
        this.handleCapabilityFrame(message)
      }
    })

    const onTerminate = (reason: string) => {
      if (!workerRegistered) {
        workerRegistered = true
        workerRegisteredReject?.(new PluginError('PLUGIN_WORKER_START', reason))
      }
      const err = new PluginError('PLUGIN_WORKER_CRASH', reason)
      for (const item of [...this.inflight.values()]) {
        this.finishInvocation(item.reqId, err)
      }
      void this.dispose()
    }

    channel.onDisconnect(() => onTerminate('插件热进程通信通道意外断开'))
    child.once('error', error => onTerminate(`插件热进程启动失败：${error.message}`))
    child.once('exit', (code, signal) => {
      if (!this.closed) {
        const tail = this.stderrBuffer.trim().slice(-1000)
        onTerminate(`插件热进程提前退出（${code ?? signal ?? 'unknown'}）${tail ? ': ' + tail : ''}`)
      }
    })

    await channel.waitForReady(5000)
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        workerReadyPromise,
        new Promise<void>((_resolve, reject) => {
          readyTimer = setTimeout(() => {
            reject(new PluginError('PLUGIN_WORKER_UNSUPPORTED', '插件入口未调用 $AE.defineTools() 注册持久化处理函数'))
          }, 5000)
        }),
      ])
    } finally {
      if (readyTimer) clearTimeout(readyTimer)
    }
    this.armIdleEviction()
  }

  private armIdleEviction(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.closed || this.inflight.size > 0) return
    this.idleTimer = setTimeout(() => {
      if (!this.closed && this.inflight.size === 0) {
        void this.dispose()
      }
    }, WORKER_IDLE_TTL_MS)
    this.idleTimer.unref?.()
  }

  private handleWorkerResponse(message: Record<string, unknown>): void {
    const reqId = String(message.reqId)
    const pending = this.inflight.get(reqId)
    if (!pending) return
    if (message.error !== undefined) {
      const msg = typeof message.error === 'string'
        ? message.error
        : object(message.error) && typeof message.error.message === 'string'
          ? message.error.message
          : '插件报告错误'
      this.finishInvocation(reqId, new PluginError('PLUGIN_REPORTED_ERROR', '插件报告错误：' + msg.slice(0, 4000)))
      return
    }
    try {
      const artifacts = parseArtifacts(message.artifacts)
      const stderrSlice = this.stderrBuffer.slice(pending.stderrSnapshotLen)
      this.finishInvocation(reqId, undefined, {
        result: message.result,
        artifacts,
        stderr: stderrSlice,
        durationMs: Date.now() - pending.startedAt,
      })
    } catch (error) {
      this.finishInvocation(reqId, error instanceof Error ? error : new PluginError('PLUGIN_OUTPUT', String(error)))
    }
  }

  private handleCapabilityFrame(message: Record<string, unknown>): void {
    const reqId = typeof message.reqId === 'string' ? message.reqId : (this.inflight.size === 1 ? [...this.inflight.keys()][0] : undefined)
    if (!reqId) return
    const pending = this.inflight.get(reqId)
    if (!pending || !this.channel) return
    pending.touchActivity()

    if (typeof message.id === 'string' && message.cancel === true) {
      pending.capabilityControllers.get(message.id)?.abort()
      return
    }
    if (typeof message.id === 'string' && typeof message.ack === 'number') {
      const ack = pending.eventAcks.get(message.id)
      if (ack?.sequence === message.ack) ack.resolve()
      return
    }
    if (!pending.options.capability || typeof message.id !== 'string' || typeof message.capability !== 'string'
      || typeof message.method !== 'string' || !object(message.args)) {
      this.channel.send({ aetherCapability: 1, id: String(message.id ?? ''), error: '插件宿主请求无效' })
      return
    }
    const id = message.id
    const capController = new AbortController()
    pending.capabilityControllers.set(id, capController)
    const signal = pending.options.signal
      ? AbortSignal.any([pending.options.signal, capController.signal])
      : capController.signal

    let sequence = 0
    const onEvent = async (event: unknown): Promise<void> => {
      pending.touchActivity()
      const currentSeq = ++sequence
      if (!this.channel?.isConnected() || !this.inflight.has(reqId)) return
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { pending.eventAcks.delete(id); reject(new PluginError('PLUGIN_CANCELLED', '流调用已取消', 409)) }
        signal.addEventListener('abort', onAbort, { once: true })
        pending.eventAcks.set(id, {
          sequence: currentSeq,
          resolve: () => {
            signal.removeEventListener('abort', onAbort)
            pending.eventAcks.delete(id)
            resolve()
          },
        })
        this.channel?.send({ aetherCapability: 1, id, event, sequence: currentSeq }, err => {
          if (err) {
            signal.removeEventListener('abort', onAbort)
            pending.eventAcks.delete(id)
            reject(err)
          }
        })
      })
    }

    void Promise.resolve(pending.options.capability(
      { capability: message.capability, method: message.method, args: message.args },
      signal,
      onEvent,
    )).then(result => {
      pending.capabilityControllers.delete(id)
      pending.eventAcks.delete(id)
      if (this.channel?.isConnected()) {
        this.channel.send({ aetherCapability: 1, id, result })
      }
    }).catch(error => {
      pending.capabilityControllers.delete(id)
      pending.eventAcks.delete(id)
      if (this.channel?.isConnected()) {
        const messageText = error instanceof Error ? error.message : String(error)
        this.channel.send({ aetherCapability: 1, id, error: messageText })
      }
    })
  }

  private finishInvocation(reqId: string, error?: Error, result?: PluginRunResult): void {
    const pending = this.inflight.get(reqId)
    if (!pending) return
    this.inflight.delete(reqId)
    if (pending.idleTimer) clearTimeout(pending.idleTimer)
    if (pending.wallTimer) clearTimeout(pending.wallTimer)
    pending.cleanupAbort()
    for (const ctrl of pending.capabilityControllers.values()) ctrl.abort()
    pending.capabilityControllers.clear()
    pending.eventAcks.clear()
    this.lastUsedAt = Date.now()
    if (error) pending.reject(error)
    else if (result) pending.resolve(result)

    if (this.requestCount >= WORKER_MAX_REQUESTS && this.inflight.size === 0) {
      void this.dispose()
    } else {
      this.armIdleEviction()
    }
  }

  async invoke(toolName: string, args: unknown, options: PluginRunOptions): Promise<PluginRunResult> {
    // Serialize calls per worker so stderr attribution, timeouts, and AsyncLocalStorage stay deterministic.
    const run = async (): Promise<PluginRunResult> => {
      await this.ensureStarted()
      if (this.closed || !this.channel?.isConnected()) {
        throw new PluginError('PLUGIN_WORKER_CLOSED', '插件热进程不可用')
      }
      if (options.signal?.aborted) throw new PluginError('PLUGIN_CANCELLED', '插件运行已取消', 409)
      if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined }
      this.requestCount++
      this.lastUsedAt = Date.now()

      const reqId = crypto.randomUUID()
      const explicitTimeout = options.timeoutMs !== undefined && options.timeoutMs > 0
      const timeoutMs = explicitTimeout ? options.timeoutMs! : DEFAULT_PLUGIN_TIMEOUT_MS
      const maxWallMs = explicitTimeout ? timeoutMs : Math.max(timeoutMs, DEFAULT_PLUGIN_MAX_WALL_MS)

      return await new Promise<PluginRunResult>((resolve, reject) => {
        const pending: PendingInvocation = {
          reqId,
          options,
          startedAt: Date.now(),
          stderrSnapshotLen: this.stderrBuffer.length,
          capabilityControllers: new Map(),
          eventAcks: new Map(),
          cleanupAbort: () => options.signal?.removeEventListener('abort', onAbort),
          touchActivity: () => {
            if (!explicitTimeout && timeoutMs) {
              if (pending.idleTimer) clearTimeout(pending.idleTimer)
              pending.idleTimer = setTimeout(() => {
                this.finishInvocation(reqId, new PluginError('PLUGIN_TIMEOUT', `插件运行超过默认空闲 ${timeoutMs}ms`, 408, { timeoutMs }))
                void this.dispose()
              }, timeoutMs)
            }
          },
          resolve,
          reject,
        }
        const onAbort = () => {
          this.finishInvocation(reqId, new PluginError('PLUGIN_CANCELLED', '插件运行已取消', 409))
          void this.dispose()
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        if (timeoutMs) {
          pending.idleTimer = setTimeout(() => {
            this.finishInvocation(reqId, new PluginError('PLUGIN_TIMEOUT', `插件运行超过${explicitTimeout ? '调用方设置的' : '默认空闲'} ${timeoutMs}ms`, 408, { timeoutMs }))
            void this.dispose()
          }, timeoutMs)
        }
        if (!explicitTimeout && maxWallMs > timeoutMs) {
          pending.wallTimer = setTimeout(() => {
            this.finishInvocation(reqId, new PluginError('PLUGIN_TIMEOUT', `插件运行超过总时长上限 ${maxWallMs}ms`, 408, { timeoutMs: maxWallMs }))
            void this.dispose()
          }, maxWallMs)
        }

        this.inflight.set(reqId, pending)
        this.channel!.send({
          aetherWorker: 1,
          reqId,
          tool: toolName,
          args,
          context: {
            pluginId: this.snapshot.id,
            revision: this.snapshot.revision,
            sessionId: options.hostContext?.sessionId ?? null,
            workspacePath: options.hostContext?.workspacePath ?? null,
          },
        }, err => {
          if (err) {
            this.finishInvocation(reqId, new PluginError('PLUGIN_WORKER_WRITE', `发送插件调用失败：${err.message}`))
            void this.dispose()
          }
        })
      })
    }

    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined }
    this.onEvict(this)
    for (const reqId of [...this.inflight.keys()]) {
      this.finishInvocation(reqId, new PluginError('PLUGIN_WORKER_CLOSED', '插件热进程已停止'))
    }
    this.channel?.close()
    this.channel = undefined
    const child = this.child
    const sandboxHandle = this.sandboxHandle
    this.child = undefined
    this.sandboxHandle = undefined
    try {
      if (sandboxHandle) await sandboxHandle.terminate()
      else if (child && child.exitCode === null && !child.killed) await stopCommandProcessTree(child, this.startedAt || Date.now())
    } catch {
      try { child?.kill('SIGKILL') } catch { /* ignore */ }
    }
  }
}

export class PluginWorkerPool {
  private readonly workers = new Map<string, WarmPluginWorker>()
  private readonly unsubscribeChange: () => void

  constructor() {
    this.unsubscribeChange = onPluginChanged(change => {
      if (change.reason === 'settings' && change.hotReload !== false) return
      void this.disposePlugin(change.tenantId, change.pluginId)
    })
  }

  private buildKey(snapshot: PluginSnapshot, entryPath: string, options: PluginRunOptions): string {
    const securityMode = options.securityMode ?? 'standard'
    const cwd = path.resolve(options.cwd ?? snapshot.directory)
    const sandboxKey = options.sandbox
      ? JSON.stringify({
          fsMode: options.sandbox.fsMode ?? 'none',
          networkMode: options.sandbox.networkMode ?? 'none',
          reuseWorkspaceCache: Boolean(options.sandbox.reuseWorkspaceCache),
          envAllowlist: options.sandbox.envAllowlist ?? [],
        })
      : 'default'
    const workspacePath = options.hostContext?.workspacePath ?? ''
    return JSON.stringify([snapshot.tenantId, snapshot.id, snapshot.revision, snapshot.hash, entryPath, securityMode, sandboxKey, cwd, workspacePath])
  }

  private hitCount = 0
  private coldStartCount = 0

  async invoke(
    snapshot: PluginSnapshot,
    entryPath: string,
    toolName: string,
    args: unknown,
    options: PluginRunOptions,
  ): Promise<PluginRunResult & { workerPid?: number }> {
    const key = this.buildKey(snapshot, entryPath, options)
    let worker = this.workers.get(key)
    if (worker && worker.isClosed) {
      this.workers.delete(key)
      worker = undefined
    }
    if (!worker) {
      this.coldStartCount++
      await this.evictIfFull()
      worker = new WarmPluginWorker(key, snapshot, entryPath, options, evicted => {
        if (this.workers.get(evicted.key) === evicted) {
          this.workers.delete(evicted.key)
        }
      })
      this.workers.set(key, worker)
    } else {
      this.hitCount++
      // Refresh LRU order
      this.workers.delete(key)
      this.workers.set(key, worker)
    }

    const result = await worker.invoke(toolName, args, options)
    return { ...result, workerPid: worker.pid }
  }

  private async evictIfFull(): Promise<void> {
    while (this.workers.size >= MAX_WARM_WORKERS) {
      const oldestKey = this.workers.keys().next().value
      if (!oldestKey) break
      const oldest = this.workers.get(oldestKey)
      this.workers.delete(oldestKey)
      if (oldest) await oldest.dispose()
    }
  }

  async disposePlugin(tenantId: string, pluginId: string): Promise<void> {
    const targets: WarmPluginWorker[] = []
    for (const worker of this.workers.values()) {
      if (worker.tenantId === tenantId && worker.pluginId === pluginId) {
        targets.push(worker)
      }
    }
    await Promise.all(targets.map(worker => worker.dispose()))
  }

  async stopAll(): Promise<void> {
    const all = [...this.workers.values()]
    this.workers.clear()
    await Promise.all(all.map(worker => worker.dispose()))
  }

  size(): number {
    return this.workers.size
  }

  stats(): {
    activeWorkers: number
    maxWorkers: number
    hitCount: number
    coldStartCount: number
    workers: Array<{ tenantId: string; pluginId: string; revision: number; pid?: number }>
  } {
    return {
      activeWorkers: this.workers.size,
      maxWorkers: MAX_WARM_WORKERS,
      hitCount: this.hitCount,
      coldStartCount: this.coldStartCount,
      workers: [...this.workers.values()].map(worker => ({
        tenantId: worker.tenantId,
        pluginId: worker.pluginId,
        revision: worker.revision,
        pid: worker.pid,
      })),
    }
  }

  resetStats(): void {
    this.hitCount = 0
    this.coldStartCount = 0
  }

  close(): void {
    this.unsubscribeChange()
    void this.stopAll()
  }
}

export const pluginWorkerPool = new PluginWorkerPool()
