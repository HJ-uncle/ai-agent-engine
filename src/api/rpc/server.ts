import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { CommandJobManager } from '../../core/command-jobs/index.js'
import { getRuntimeIdentity } from '../../runtime/identity.js'
import type { McpElicitationBroker } from '../../tools/mcp/elicitation-broker.js'
import type { McpSessionPool } from '../../tools/mcp/session-pool.js'
import { dispatchRpcMethod } from './handlers.js'
import {
  MAX_RPC_FRAME_BYTES,
  NdjsonDecoder,
  NdjsonFrameTooLargeError,
  encodeNdjsonFrame,
} from './ndjson-codec.js'
import { RpcNotificationHub, type RpcNotificationTarget } from './notifications.js'
import {
  RPC_CAPABILITIES,
  RPC_ERROR_CODES,
  RPC_PROTOCOL_VERSION,
  RpcError,
  createErrorResponse,
  createNotification,
  createSuccessResponse,
  type JsonRpcId,
  type RpcAuthenticateParams,
  type RpcAuthenticateResult,
  type RpcClientRole,
  type RpcNotificationMethod,
} from './protocol.js'

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3000

export interface RpcServerLogger {
  info?: (obj: Record<string, unknown>, msg?: string) => void
  warn?: (obj: Record<string, unknown>, msg?: string) => void
  error?: (obj: Record<string, unknown>, msg?: string) => void
}

export interface LocalRpcServerOptions {
  pipePath: string
  token: string
  fastify: FastifyInstance
  instanceId?: string
  handshakeTimeoutMs?: number
  maxFrameBytes?: number
  commandOutputBatchMs?: number
  elicitationBroker?: McpElicitationBroker
  sessionPool?: McpSessionPool
  commandJobs?: CommandJobManager
  getInstanceToken?: () => string
  logger?: RpcServerLogger
}

/**
 * Constant-time token comparison using SHA-256 + crypto.timingSafeEqual.
 * Never throws on mismatched token lengths.
 */
export function verifyRpcToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false
  const digestProvided = createHash('sha256').update(provided, 'utf8').digest()
  const digestExpected = createHash('sha256').update(expected, 'utf8').digest()
  const digestMatches = timingSafeEqual(digestProvided, digestExpected)
  const rawProvided = Buffer.from(provided, 'utf8')
  const rawExpected = Buffer.from(expected, 'utf8')
  if (rawProvided.length !== rawExpected.length) return false
  return digestMatches && timingSafeEqual(rawProvided, rawExpected)
}

interface RpcClientConnection extends RpcNotificationTarget {
  readonly socket: net.Socket
  authenticated: boolean
  closing: boolean
  role: RpcClientRole
  subscriptions: Set<string> | null // null = wildcard (receive all broadcast notifications)
  handshakeTimer: ReturnType<typeof setTimeout> | null
  decoder: NdjsonDecoder
  sendRaw(payload: unknown): void
}

function isPosixSocketPath(pipePath: string): boolean {
  return process.platform !== 'win32' && !pipePath.startsWith('\\\\.\\pipe\\')
}

export class LocalRpcServer {
  readonly pipePath: string
  readonly instanceId: string

  private readonly token: string
  private readonly fastify: FastifyInstance
  private readonly handshakeTimeoutMs: number
  private readonly maxFrameBytes: number
  private readonly logger?: RpcServerLogger
  private readonly elicitationBroker?: McpElicitationBroker
  private readonly commandJobs?: CommandJobManager
  private readonly getInstanceToken?: () => string
  private readonly notificationHub: RpcNotificationHub

  private server: net.Server | null = null
  private readonly clients = new Map<string, RpcClientConnection>()
  private readonly authenticatedClients = new Set<RpcClientConnection>()
  private started = false
  private closed = false
  private closePromise: Promise<void> | null = null

  constructor(options: LocalRpcServerOptions) {
    this.pipePath = options.pipePath
    this.token = options.token
    this.fastify = options.fastify
    this.instanceId = options.instanceId ?? getRuntimeIdentity().instanceId
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_RPC_FRAME_BYTES
    this.logger = options.logger
    this.elicitationBroker = options.elicitationBroker
    this.commandJobs = options.commandJobs
    this.getInstanceToken = options.getInstanceToken

    this.notificationHub = new RpcNotificationHub({
      getClients: () => this.authenticatedClients,
      elicitationBroker: options.elicitationBroker,
      sessionPool: options.sessionPool,
      commandJobs: options.commandJobs,
      batchIntervalMs: options.commandOutputBatchMs,
    })
  }

  get clientCount(): number {
    return this.authenticatedClients.size
  }

  get activeSocketCount(): number {
    return this.clients.size
  }

  get activeCommandSubscriptionCount(): number {
    return this.notificationHub.activeCommandSubscriptionCount
  }

  async start(): Promise<void> {
    if (this.started) return
    if (this.closed) {
      throw new Error('LocalRpcServer cannot be restarted after close()')
    }

    if (isPosixSocketPath(this.pipePath)) {
      const dir = path.dirname(this.pipePath)
      if (dir && dir !== '.') {
        fs.mkdirSync(dir, { recursive: true })
      }
      try {
        fs.unlinkSync(this.pipePath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'ENOENT') throw error
      }
    }

    const server = net.createServer(socket => {
      this.handleConnection(socket)
    })
    this.server = server

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.pipePath)
    })

    if (isPosixSocketPath(this.pipePath)) {
      try {
        fs.chmodSync(this.pipePath, 0o600)
      } catch (error) {
        this.logger?.warn?.({ err: error, pipePath: this.pipePath }, 'Failed to chmod UDS socket to 0600')
      }
    }

    server.on('error', error => {
      this.logger?.error?.({ err: error, pipePath: this.pipePath }, 'LocalRpcServer runtime error')
    })

    this.notificationHub.start()
    this.started = true
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true

    this.closePromise = (async () => {
      this.notificationHub.dispose()

      for (const client of [...this.clients.values()]) {
        this.clearHandshakeTimer(client)
        client.closing = true
        this.authenticatedClients.delete(client)
        try {
          client.socket.end()
          client.socket.destroy()
        } catch {
          // Ignore already-closed sockets.
        }
      }
      this.clients.clear()
      this.authenticatedClients.clear()

      const server = this.server
      this.server = null
      if (server) {
        await new Promise<void>(resolve => {
          server.close(() => resolve())
        })
      }

      if (isPosixSocketPath(this.pipePath)) {
        try {
          fs.unlinkSync(this.pipePath)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          if (code !== 'ENOENT') {
            this.logger?.warn?.({ err: error, pipePath: this.pipePath }, 'Failed to unlink UDS socket on close')
          }
        }
      }
    })()

    return this.closePromise
  }

  private handleConnection(socket: net.Socket): void {
    if (this.closed) {
      socket.destroy()
      return
    }

    const clientId = randomUUID()
    const client: RpcClientConnection = {
      id: clientId,
      socket,
      authenticated: false,
      closing: false,
      role: 'control',
      subscriptions: null,
      handshakeTimer: null,
      decoder: null as unknown as NdjsonDecoder,
      isWritable: () => !client.closing && !socket.destroyed && socket.writable,
      acceptsNotification: (method: RpcNotificationMethod) => {
        if (client.subscriptions === null) return true
        return client.subscriptions.has('*') || client.subscriptions.has(method)
      },
      sendRaw: (payload: unknown) => {
        if (client.closing || socket.destroyed || !socket.writable) return
        socket.write(encodeNdjsonFrame(payload))
      },
      sendNotification: <TParams>(method: RpcNotificationMethod, params: TParams) => {
        if (client.closing || socket.destroyed || !socket.writable) return
        socket.write(encodeNdjsonFrame(createNotification(method, params)))
      },
    }

    client.decoder = new NdjsonDecoder({
      maxFrameBytes: this.maxFrameBytes,
      onFrame: rawJson => {
        if (client.closing) return
        this.handleRawFrame(client, rawJson)
      },
      onError: error => {
        if (client.closing) return
        if (error instanceof NdjsonFrameTooLargeError) {
          this.rejectAndClose(
            client,
            null,
            RPC_ERROR_CODES.FRAME_TOO_LARGE,
            error.message,
          )
        } else {
          this.rejectAndClose(
            client,
            null,
            RPC_ERROR_CODES.PARSE_ERROR,
            error.message,
          )
        }
      },
    })

    this.clients.set(clientId, client)

    client.handshakeTimer = setTimeout(() => {
      client.handshakeTimer = null
      if (!client.authenticated && !client.closing) {
        this.rejectAndClose(
          client,
          null,
          RPC_ERROR_CODES.UNAUTHORIZED,
          'Unauthorized: authentication timeout',
        )
      }
    }, this.handshakeTimeoutMs)
    client.handshakeTimer.unref?.()

    socket.on('data', (chunk: Buffer) => {
      if (client.closing) return
      client.decoder.push(chunk)
    })

    const onCleanup = (): void => {
      this.cleanupClient(client)
    }
    socket.once('close', onCleanup)
    socket.on('error', () => {
      this.cleanupClient(client)
    })
  }

  private handleRawFrame(client: RpcClientConnection, rawJson: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawJson)
    } catch {
      if (!client.authenticated) {
        this.rejectAndClose(client, null, RPC_ERROR_CODES.PARSE_ERROR, 'Parse error')
      } else {
        client.sendRaw(createErrorResponse(null, RPC_ERROR_CODES.PARSE_ERROR, 'Parse error'))
      }
      return
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (!client.authenticated) {
        this.rejectAndClose(client, null, RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request')
      } else {
        client.sendRaw(createErrorResponse(null, RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request'))
      }
      return
    }

    const msg = parsed as Record<string, unknown>
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id')
    const rawId = msg.id
    const id: JsonRpcId =
      typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method.length === 0) {
      if (!client.authenticated) {
        this.rejectAndClose(client, id, RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request')
      } else {
        client.sendRaw(createErrorResponse(id, RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request'))
      }
      return
    }

    const method = msg.method
    const params = msg.params

    if (!client.authenticated) {
      if (method !== 'rpc.authenticate') {
        this.rejectAndClose(
          client,
          id,
          RPC_ERROR_CODES.UNAUTHORIZED,
          'Unauthorized: first frame must be rpc.authenticate',
        )
        return
      }
      this.handleAuthenticate(client, id, hasId, params)
      return
    }

    if (method === 'rpc.authenticate') {
      this.handleAuthenticate(client, id, hasId, params)
      return
    }

    // Dispatch authenticated business RPCs concurrently without head-of-line blocking.
    void this.executeRequest(client, id, hasId, method, params)
  }

  private handleAuthenticate(
    client: RpcClientConnection,
    id: JsonRpcId,
    hasId: boolean,
    rawParams: unknown,
  ): void {
    const params =
      rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
        ? (rawParams as Partial<RpcAuthenticateParams>)
        : undefined

    if (!verifyRpcToken(params?.token, this.token)) {
      this.rejectAndClose(client, id, RPC_ERROR_CODES.UNAUTHORIZED, 'Unauthorized')
      return
    }

    this.clearHandshakeTimer(client)
    client.authenticated = true
    client.role = params?.role === 'stream' ? 'stream' : 'control'
    if (Array.isArray(params?.subscriptions)) {
      const normalized = params.subscriptions.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
      client.subscriptions = normalized.includes('*') ? null : new Set(normalized)
    } else {
      client.subscriptions = null
    }
    this.authenticatedClients.add(client)

    if (hasId) {
      const result: RpcAuthenticateResult = {
        ok: true,
        protocolVersion: RPC_PROTOCOL_VERSION,
        instanceId: this.instanceId,
        capabilities: [...RPC_CAPABILITIES],
      }
      client.sendRaw(createSuccessResponse(id, result))
    }
  }

  private async executeRequest(
    client: RpcClientConnection,
    id: JsonRpcId,
    hasId: boolean,
    method: string,
    params: unknown,
  ): Promise<void> {
    try {
      const result = await dispatchRpcMethod(method, params, client, {
        fastify: this.fastify,
        instanceId: this.instanceId,
        getClientCount: () => this.authenticatedClients.size,
        notificationHub: this.notificationHub,
        elicitationBroker: this.elicitationBroker,
        commandJobs: this.commandJobs,
        getInstanceToken: this.getInstanceToken,
      })
      if (hasId && client.isWritable()) {
        client.sendRaw(createSuccessResponse(id, result))
      }
    } catch (error) {
      if (!hasId || !client.isWritable()) return
      if (error instanceof RpcError) {
        client.sendRaw(createErrorResponse(id, error.code, error.message, error.data))
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      client.sendRaw(createErrorResponse(id, RPC_ERROR_CODES.INTERNAL_ERROR, message))
    }
  }

  private rejectAndClose(
    client: RpcClientConnection,
    id: JsonRpcId,
    code: number,
    message: string,
  ): void {
    this.clearHandshakeTimer(client)
    client.closing = true
    this.authenticatedClients.delete(client)

    const socket = client.socket
    if (!socket.destroyed && socket.writable) {
      const frame = encodeNdjsonFrame(createErrorResponse(id, code, message))
      socket.end(frame)
      // Safety net in case the remote peer never closes its half.
      const destroyTimer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy()
      }, 100)
      destroyTimer.unref?.()
    } else if (!socket.destroyed) {
      socket.destroy()
    }
    this.cleanupClient(client)
  }

  private clearHandshakeTimer(client: RpcClientConnection): void {
    if (client.handshakeTimer) {
      clearTimeout(client.handshakeTimer)
      client.handshakeTimer = null
    }
  }

  private cleanupClient(client: RpcClientConnection): void {
    this.clearHandshakeTimer(client)
    this.authenticatedClients.delete(client)
    this.clients.delete(client.id)
    this.notificationHub.cleanupClient(client.id)
  }
}
