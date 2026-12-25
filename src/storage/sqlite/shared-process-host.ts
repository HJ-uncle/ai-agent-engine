import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type {
  Client,
  Config,
  InArgs,
  InStatement,
  Replicated,
  ResultSet,
  Row,
  Transaction,
  TransactionMode,
  Value,
} from '@libsql/client'
import {
  allocateLocalSqliteEpoch,
  LocalSqliteProcessClient,
  registerLocalSqliteEpoch,
  type LocalSqliteOptions,
  type SqliteCloseableClient,
  type SqliteCloseReceipt,
} from './local-process-client.js'

export type SqliteClientPriority = 'primary' | 'aux'

export interface SharedSqliteClientOptions extends LocalSqliteOptions {
  /** Scheduling priority inside the shared SQLite process (`primary` preempts `aux`). */
  priority?: SqliteClientPriority
}

export interface SharedSqliteHostStats {
  enabled: boolean
  running: boolean
  pid: number | null
  attachedClients: number
  openHandles: number
  hibernatedHandles: number
  handles: Array<{
    handleId: string
    priority: SqliteClientPriority
    hibernated: boolean
    pending: number
    transactions: number
  }>
}

/**
 * Fixed multi-database SQLite child-process program.
 *
 * Hosts multiple independent SQLite database files inside ONE Node child process:
 * - Each handle owns isolated write + optional WAL read-only native connections.
 * - Cross-handle scheduler always dispatches `primary` work before `aux` work and
 *   yields via `setImmediate` between `aux` operations so bulk indexing/memory writes
 *   never starve primary conversation/coordination queries.
 * - Individual auxiliary handles can be closed (`closeHandle`) on idle to free page
 *   cache and OS file descriptors without paying a Node process respawn penalty.
 */
export const MULTIPLEXED_SQLITE_PROCESS = String.raw`
const handles = new Map()
const hostCloseErrors = []
let hostClosing = false
let hostDisposed = false
let hostShutdownPromise = null
let draining = false
let drainScheduled = false

function isReadOnlyQuery(stmt) {
  const raw = typeof stmt === 'string' ? stmt : (stmt && typeof stmt.sql === 'string' ? stmt.sql : '')
  if (!raw) return false
  let s = raw.trim()
  while (s.length) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n')
      s = nl < 0 ? '' : s.slice(nl + 1).trimStart()
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/')
      if (end < 0) return false
      s = s.slice(end + 2).trimStart()
    } else {
      break
    }
  }
  const trimmed = s.replace(/;+\s*$/, '')
  if (!trimmed || trimmed.includes(';')) return false
  if (/^(?:SELECT|VALUES|EXPLAIN)\b/i.test(trimmed)) return true
  if (/^WITH\b/i.test(trimmed)) {
    return !/\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i.test(trimmed)
  }
  return false
}

const makeError = (message, code) => Object.assign(new Error(message), { code })
const wireError = value => ({
  name: value?.name || 'Error',
  message: value?.message || String(value),
  code: value?.code,
  extendedCode: value?.extendedCode,
  rawCode: value?.rawCode,
  statementIndex: value?.statementIndex,
})

const send = value => new Promise(resolve => {
  if (!process.connected) { resolve(false); return }
  try { process.send(value, cause => resolve(!cause)) } catch { resolve(false) }
})

const formatResult = value => ({
  columns: value.columns,
  columnTypes: value.columnTypes,
  rowsAffected: value.rowsAffected,
  lastInsertRowid: value.lastInsertRowid,
  rows: value.rows.map(row => Array.from({ length: row.length }, (_, index) => row[index])),
})

function disposeHandleNative(h) {
  if (!h || h.disposed) return { nativeClosed: true, errors: h ? h.closeErrors : [] }
  h.disposed = true
  try { h.active?.tx.close() } catch (cause) { h.closeErrors.push(wireError(cause).message) }
  h.active = null
  try { h.roDb?.close() } catch (cause) { h.closeErrors.push(wireError(cause).message) }
  try { if (h.roNativeDb?.open) h.roNativeDb.close() } catch (cause) { h.closeErrors.push(wireError(cause).message) }
  if (h.roNativeDb && h.roNativeDb.open !== false) {
    h.closeErrors.push('Native SQLite read-only connection did not confirm closure')
  }
  h.roDb = null
  h.roNativeDb = null
  try { h.db?.close() } catch (cause) { h.closeErrors.push(wireError(cause).message) }
  try { if (h.nativeDb?.open) h.nativeDb.close() } catch (cause) { h.closeErrors.push(wireError(cause).message) }
  if (h.nativeDb && h.nativeDb.open !== false) {
    h.closeErrors.push('Native SQLite connection did not confirm closure')
  }
  const nativeClosed = (!h.nativeDb || h.nativeDb.open === false) && (!h.roNativeDb || h.roNativeDb.open === false)
  return { nativeClosed, errors: h.closeErrors }
}

function disposeAllHandles() {
  if (hostDisposed) return true
  hostDisposed = true
  let allClosed = true
  for (const h of handles.values()) {
    const res = disposeHandleNative(h)
    if (!res.nativeClosed) allClosed = false
    for (const msg of res.errors) hostCloseErrors.push(msg)
  }
  handles.clear()
  return allClosed
}

function shutdownHost(code = 1) {
  if (hostShutdownPromise) return hostShutdownPromise
  hostClosing = true
  disposeAllHandles()
  hostShutdownPromise = Promise.resolve().then(() => process.exit(hostCloseErrors.length ? 1 : code))
  return hostShutdownPromise
}

process.on('disconnect', () => { void shutdownHost(1) })

async function initReadOnlyConnection(h) {
  if (h.roDb || !h.roInitMeta || h.roInitMeta.memory || h.roInitMeta.hasSyncUrl) return
  let candidateNative = null
  try {
    const modeRes = await h.db.execute('PRAGMA journal_mode')
    const mode = String(modeRes?.rows?.[0]?.[0] ?? '').toLowerCase()
    if (mode !== 'wal') return
    const { NativeDatabase, Sqlite3Client, filename, options } = h.roInitMeta
    candidateNative = new NativeDatabase(filename, options)
    const candidateDb = new Sqlite3Client(filename, options, candidateNative, h.intMode)
    await candidateDb.execute('PRAGMA query_only=ON')
    for (const sql of h.pragmas) {
      if (/^PRAGMA\s+(?:cache_size|temp_store|busy_timeout)\s*=/i.test(sql.trim())) {
        await candidateDb.execute(sql)
      }
    }
    h.roNativeDb = candidateNative
    h.roDb = candidateDb
  } catch {
    try { if (candidateNative?.open) candidateNative.close() } catch {}
    h.roNativeDb = null
    h.roDb = null
  }
}

async function configureHandle(h) {
  if (h.configured) return
  for (const sql of h.pragmas) await h.db.execute(sql)
  await initReadOnlyConnection(h)
  h.configured = true
}

async function executeHandleRequest(h, request) {
  const { op, args = [], txId } = request
  if (op === 'closeHandle') {
    h.closing = true
    for (const waiting of h.queue.splice(0)) {
      await send({ id: waiting.id, handleId: h.id, error: wireError(makeError('The client is closed', 'CLIENT_CLOSED')) })
    }
    for (const waiting of h.roQueue.splice(0)) {
      await send({ id: waiting.id, handleId: h.id, error: wireError(makeError('The client is closed', 'CLIENT_CLOSED')) })
    }
    const res = disposeHandleNative(h)
    handles.delete(h.id)
    return { token: request.closeToken, nativeClosed: res.nativeClosed, errors: res.errors }
  }
  if (txId) {
    if (!h.active || h.active.id !== txId) throw makeError('The transaction is closed', 'TRANSACTION_CLOSED')
    const tx = h.active.tx
    try {
      if (op === 'execute') return formatResult(await tx.execute(...args))
      if (op === 'batch') return (await tx.batch(...args)).map(formatResult)
      if (op === 'executeMultiple') return await tx.executeMultiple(...args)
      if (op === 'commit') return await tx.commit()
      if (op === 'rollback') return await tx.rollback()
      if (op === 'txClose') return tx.close()
      throw makeError('Unknown transaction operation', 'CLIENT_INVALID_OPERATION')
    } finally {
      if (tx.closed) h.active = null
    }
  }
  await configureHandle(h)
  if (op === 'execute') return formatResult(await h.db.execute(...args))
  if (op === 'batch') return (await h.db.batch(...args)).map(formatResult)
  if (op === 'migrate') return (await h.db.migrate(...args)).map(formatResult)
  if (op === 'executeMultiple') return await h.db.executeMultiple(...args)
  if (op === 'sync') return await h.db.sync()
  if (op === 'transaction') {
    const mode = args[0] ?? 'write'
    const begin = { write: 'BEGIN IMMEDIATE', read: 'BEGIN TRANSACTION READONLY', deferred: 'BEGIN DEFERRED' }[mode]
    if (!begin) throw makeError('Unknown transaction mode', 'UNKNOWN_TRANSACTION_MODE')
    await h.db.execute(begin)
    const tx = new h.Sqlite3Transaction(h.nativeDb, h.intMode)
    h.active = { id: request.id, tx }
    return request.id
  }
  throw makeError('Unknown client operation', 'CLIENT_INVALID_OPERATION')
}

async function roDrain(h) {
  if (h.roBusy || h.closing || hostClosing || !h.roDb || !h.roQueue.length) return
  h.roBusy = true
  const request = h.roQueue.shift()
  try {
    const value = formatResult(await h.roDb.execute(...(request.args || [])))
    await send({ id: request.id, handleId: h.id, value })
  } catch (cause) {
    await send({ id: request.id, handleId: h.id, error: wireError(cause) })
  } finally {
    h.roBusy = false
    if (!h.closing && !hostClosing && h.roQueue.length) {
      setImmediate(() => { void roDrain(h) })
    }
  }
}

function pickNextWork() {
  for (const targetPriority of ['primary', 'aux']) {
    for (const h of handles.values()) {
      if (h.priority !== targetPriority || h.busy || !h.queue.length) continue
      const index = h.active
        ? h.queue.findIndex(item => item.op === 'closeHandle' || item.txId === h.active.id)
        : 0
      if (index >= 0) return { h, index }
    }
  }
  return null
}

function scheduleDrain(yieldTurn = false) {
  if (draining || drainScheduled || hostClosing) return
  drainScheduled = true
  const run = () => {
    drainScheduled = false
    void drainNext()
  }
  if (yieldTurn) setImmediate(run)
  else queueMicrotask(run)
}

async function drainNext() {
  if (draining || hostClosing) return
  const picked = pickNextWork()
  if (!picked) return
  const { h, index } = picked
  draining = true
  h.busy = true
  const request = h.queue.splice(index, 1)[0]
  try {
    const value = await executeHandleRequest(h, request)
    if (request.op === 'closeHandle') {
      await send({ id: 0, handleId: h.id, closeControl: value })
    } else {
      await send({
        id: request.id,
        handleId: h.id,
        value,
        txClosed: request.txId ? h.active?.id !== request.txId : undefined,
      })
    }
  } catch (cause) {
    await send({
      id: request.id,
      handleId: h.id,
      error: wireError(cause),
      txClosed: request.txId ? h.active?.id !== request.txId : undefined,
    })
  } finally {
    h.busy = false
    draining = false
    if (!hostClosing && pickNextWork()) {
      // Yield a macrotask after aux work so incoming primary IPC requests can preempt immediately.
      scheduleDrain(h.priority === 'aux')
    }
  }
}

process.on('message', request => {
  if (!request || typeof request !== 'object') return
  if (request.op === 'closeHost') {
    hostClosing = true
    void (async () => {
      for (const h of handles.values()) {
        h.closing = true
        for (const waiting of h.queue.splice(0)) {
          await send({ id: waiting.id, handleId: h.id, error: wireError(makeError('The client is closed', 'CLIENT_CLOSED')) })
        }
        for (const waiting of h.roQueue.splice(0)) {
          await send({ id: waiting.id, handleId: h.id, error: wireError(makeError('The client is closed', 'CLIENT_CLOSED')) })
        }
      }
      const allClosed = disposeAllHandles()
      const ackSent = await send({
        id: 0,
        hostCloseControl: {
          token: request.closeToken,
          nativeClosed: allClosed,
          errors: hostCloseErrors,
        },
      })
      await shutdownHost(ackSent && allClosed && hostCloseErrors.length === 0 ? 0 : 1)
    })()
    return
  }

  const handleId = request.handleId
  if (request.op === 'openHandle') {
    if (hostClosing) {
      void send({ handleId, fatal: wireError(makeError('The host is closing', 'CLIENT_CLOSED')) })
      return
    }
    if (handles.has(handleId)) return
    try {
      const { modulePath, config, pragmas: settings, priority } = request.args[0]
      const { createRequire } = require('node:module')
      const requireClient = createRequire(modulePath)
      const { Sqlite3Client, Sqlite3Transaction: Transaction } = require(modulePath)
      const NativeDatabase = requireClient('libsql')
      const { expandConfig, isInMemoryConfig } = requireClient('@libsql/core/config')
      if (typeof Sqlite3Client !== 'function' || typeof Transaction !== 'function') {
        throw makeError('Installed libsql client does not expose its SQLite adapters', 'CLIENT_INCOMPATIBLE')
      }
      const expanded = expandConfig(config, true)
      if (expanded.scheme !== 'file') throw makeError('Local SQLite requires a file: URL', 'URL_SCHEME_NOT_SUPPORTED')
      const authority = expanded.authority
      if (authority && (!['', 'localhost'].includes(authority.host.toLowerCase()) ||
          authority.port !== undefined || authority.userinfo !== undefined)) {
        throw makeError('Invalid host, port, or credentials in file URL', 'URL_INVALID')
      }
      const memory = isInMemoryConfig(expanded)
      if (memory && expanded.syncUrl) throw makeError('Embedded replica requires a file database', 'URL_INVALID')
      const filename = memory ? expanded.scheme + ':' + expanded.path : expanded.path
      const options = {
        authToken: expanded.authToken,
        encryptionKey: expanded.encryptionKey,
        remoteEncryptionKey: expanded.remoteEncryptionKey,
        syncUrl: expanded.syncUrl,
        syncPeriod: expanded.syncInterval,
        readYourWrites: expanded.readYourWrites,
        offline: expanded.offline,
        timeout: expanded.timeout,
      }
      const nativeDb = new NativeDatabase(filename, options)
      const intMode = expanded.intMode
      const db = new Sqlite3Client(filename, options, nativeDb, intMode)
      handles.set(handleId, {
        id: handleId,
        priority: priority === 'primary' ? 'primary' : 'aux',
        db,
        nativeDb,
        roDb: null,
        roNativeDb: null,
        roInitMeta: { NativeDatabase, Sqlite3Client, filename, options, memory, hasSyncUrl: Boolean(expanded.syncUrl) },
        Sqlite3Transaction: Transaction,
        intMode,
        pragmas: settings,
        configured: false,
        active: null,
        busy: false,
        roBusy: false,
        closing: false,
        disposed: false,
        closeErrors: [],
        queue: [],
        roQueue: [],
      })
    } catch (cause) {
      void send({ handleId, fatal: wireError(cause) })
    }
    return
  }

  const h = handles.get(handleId)
  if (hostClosing || !h || h.closing) {
    if (request.op === 'closeHandle') {
      void send({ id: 0, handleId, closeControl: { token: request.closeToken, nativeClosed: true, errors: [] } })
    } else {
      void send({ id: request.id, handleId, error: wireError(makeError('The client is closed', 'CLIENT_CLOSED')) })
    }
    return
  }

  if (
    h.configured &&
    h.roDb &&
    (h.active || h.busy || h.queue.length > 0 || draining) &&
    !request.txId &&
    request.op === 'execute' &&
    isReadOnlyQuery(request.args && request.args[0])
  ) {
    h.roQueue.push(request)
    void roDrain(h)
    return
  }

  h.queue.push(request)
  // Auxiliary work yields to setImmediate so any primary IPC messages arriving in the
  // same libuv poll tick are enqueued first and preempt immediately.
  scheduleDrain(h.priority === 'aux')
})
`

interface WireResult {
  columns: string[]
  columnTypes: string[]
  rows: Value[][]
  rowsAffected: number
  lastInsertRowid: bigint | undefined
}
interface WireError {
  name: string
  message: string
  code?: string
  extendedCode?: string
  rawCode?: number
  statementIndex?: number
}
interface HostReply {
  id?: number
  handleId?: string
  value?: unknown
  error?: WireError
  fatal?: WireError
  txClosed?: boolean
  closeControl?: { token?: string; nativeClosed: boolean; errors: string[] }
  hostCloseControl?: { token?: string; nativeClosed: boolean; errors: string[] }
}
interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  tx?: SharedProcessTransaction
  auxSlot?: SharedProcessInstance
}

function failure(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}
function fromError(error: WireError): Error {
  return Object.assign(new Error(error.message), error)
}
function nonnegative(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! >= 0 ? value! : fallback
}
function resultSet(value: WireResult): ResultSet {
  const rows = value.rows.map(values => {
    const row = {} as Row
    Object.defineProperty(row, 'length', { value: values.length })
    values.forEach((item, index) => {
      Object.defineProperty(row, index, { value: item })
      const name = value.columns[index]
      if (!Object.hasOwn(row, name)) {
        Object.defineProperty(row, name, { value: item, enumerable: true, configurable: true, writable: true })
      }
    })
    return row
  })
  return {
    ...value,
    rows,
    toJSON() {
      return {
        columns: value.columns,
        columnTypes: value.columnTypes,
        rows: value.rows.map(row =>
          row.map(item =>
            typeof item === 'bigint'
              ? String(item)
              : item instanceof ArrayBuffer
                ? Buffer.from(item).toString('base64')
                : item,
          ),
        ),
        rowsAffected: value.rowsAffected,
        lastInsertRowid: value.lastInsertRowid === undefined ? null : String(value.lastInsertRowid),
      }
    },
  }
}

interface HandleLifecycle {
  host: SharedProcessInstance
  handleId: string
  epoch: number
  token: string
  requested: boolean
  acknowledged: boolean
  nativeClosed: boolean
  errors: string[]
  pendingOperationsAtRequest: number
  transactionsAtRequest: number
  closeTimer?: ReturnType<typeof setTimeout>
  handleClosed: Promise<void>
  resolveHandleClosed(): void
  receipt: Promise<SqliteCloseReceipt>
  joinedReceipt: Promise<SqliteCloseReceipt>
  resolveReceipt(value: SqliteCloseReceipt): void
  settled: boolean
}

interface SharedProcessInstance {
  readonly child: ChildProcess
  readonly readiness: Promise<void>
  readonly closeToken: string
  closing: boolean
  acknowledged: boolean
  nativeClosed: boolean
  exited: boolean
  stdioClosed: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
  forcedKill: boolean
  errors: string[]
  killTimer?: ReturnType<typeof setTimeout>
  readonly closedPromise: Promise<void>
  resolveClosed(): void
  readonly handles: Map<string, MultiplexedSqliteClient>
  readonly closingHandles: Map<string, HandleLifecycle>
  inFlightAux: number
  readonly auxDispatchQueue: Array<() => void>
}

export class SharedSqliteProcessHost {
  private active: SharedProcessInstance | null = null
  private lastHostClosed: Promise<void> = Promise.resolve()
  private readonly attached = new Set<MultiplexedSqliteClient>()
  private readonly closeTimeoutMs: number
  private handleSequence = 0

  constructor(options: { closeTimeoutMs?: number } = {}) {
    this.closeTimeoutMs = Math.max(1, nonnegative(options.closeTimeoutMs, 10_000))
  }

  get pid(): number | null {
    return this.active && !this.active.stdioClosed ? (this.active.child.pid ?? null) : null
  }

  getStats(): SharedSqliteHostStats {
    const handles: SharedSqliteHostStats['handles'] = []
    let openHandles = 0
    let hibernatedHandles = 0
    for (const client of this.attached) {
      if (client.isHibernated) hibernatedHandles++
      else openHandles++
      handles.push({
        handleId: client.currentHandleId,
        priority: client.priority,
        hibernated: client.isHibernated,
        pending: client.pendingCount,
        transactions: client.transactionCount,
      })
    }
    return {
      enabled: isSharedSqliteProcessEnabled(),
      running: Boolean(this.active && !this.active.stdioClosed && !this.active.exited),
      pid: this.pid,
      attachedClients: this.attached.size,
      openHandles,
      hibernatedHandles,
      handles,
    }
  }

  openClient(config: Config, options: SharedSqliteClientOptions = {}): MultiplexedSqliteClient {
    const client = new MultiplexedSqliteClient(this, config, options)
    return client
  }

  /** @internal */
  allocateHandleId(): string {
    return `h-${++this.handleSequence}-${randomUUID().slice(0, 8)}`
  }

  /** @internal */
  attachClient(client: MultiplexedSqliteClient): void {
    this.attached.add(client)
  }

  /** @internal */
  detachClient(client: MultiplexedSqliteClient): void {
    this.attached.delete(client)
    if (this.attached.size === 0 && this.active && !this.active.closing && !this.active.stdioClosed) {
      void this.retireHostInstance(this.active).catch((err) => {
        console.warn('[sqlite-host] Failed to retire idle host instance:', err)
      })
    }
  }

  /** @internal */
  ensureProcess(extraBarrier?: Promise<void>): SharedProcessInstance {
    if (this.active && !this.active.closing && !this.active.exited && !this.active.stdioClosed) {
      return this.active
    }
    const after = extraBarrier
      ? Promise.all([this.lastHostClosed.catch(() => {}), extraBarrier.catch(() => {})]).then(() => {})
      : this.lastHostClosed.catch(() => {})

    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    delete env.NODE_OPTIONS
    const child = spawn(process.execPath, ['--input-type=commonjs', '--eval', MULTIPLEXED_SQLITE_PROCESS], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      serialization: 'advanced',
      windowsHide: true,
      env,
    })

    let resolveClosed!: () => void
    const closedPromise = new Promise<void>(resolve => { resolveClosed = resolve })
    const instance: SharedProcessInstance = {
      child,
      readiness: after,
      closeToken: randomUUID(),
      closing: false,
      acknowledged: false,
      nativeClosed: false,
      exited: false,
      stdioClosed: false,
      exitCode: null,
      signal: null,
      forcedKill: false,
      errors: [],
      closedPromise,
      resolveClosed,
      handles: new Map(),
      closingHandles: new Map(),
      inFlightAux: 0,
      auxDispatchQueue: [],
    }
    this.active = instance
    this.lastHostClosed = closedPromise

    child.on('message', (reply: HostReply) => {
      if (reply.id === 0 && reply.hostCloseControl) {
        if (instance.closing && reply.hostCloseControl.token === instance.closeToken) {
          instance.acknowledged = true
          instance.nativeClosed = Boolean(reply.hostCloseControl.nativeClosed)
          if (Array.isArray(reply.hostCloseControl.errors)) {
            instance.errors.push(...reply.hostCloseControl.errors)
          }
        }
        return
      }
      const handleId = reply.handleId
      if (!handleId) return
      if (reply.id === 0 && reply.closeControl) {
        const closingState = instance.closingHandles.get(handleId)
        const owner = instance.handles.get(handleId)
        if (closingState) {
          owner?.onHandleCloseControl(closingState, reply.closeControl)
        }
        return
      }
      const owner = instance.handles.get(handleId)
      owner?.onHostMessage(instance, reply)
    })

    child.on('error', error => {
      instance.errors.push(error.message)
      for (const client of [...instance.handles.values()]) {
        client.onHostError(instance, error)
      }
    })

    child.on('exit', (code, signal) => {
      instance.exited = true
      instance.exitCode = code
      instance.signal = signal
      for (const client of [...instance.handles.values()]) {
        client.onHostExit(instance, code, signal)
      }
    })

    child.once('close', (code, signal) => {
      instance.stdioClosed = true
      instance.exitCode = code
      instance.signal = signal
      clearTimeout(instance.killTimer)
      if (this.active === instance) this.active = null
      for (const state of [...instance.closingHandles.values()]) {
        const owner = instance.handles.get(state.handleId)
        if (owner) owner.onHostClosedForHandle(state, code, signal, instance.forcedKill, instance.errors)
        else {
          clearTimeout(state.closeTimer)
          if (!state.settled) {
            state.settled = true
            state.resolveReceipt(Object.freeze({
              sourceEpoch: state.epoch,
              pid: child.pid ?? null,
              requested: state.requested,
              acknowledged: state.acknowledged,
              nativeClosed: state.nativeClosed,
              exited: true,
              stdioClosed: true,
              exitCode: code,
              signal,
              forcedKill: instance.forcedKill,
              pendingOperationsAtRequest: state.pendingOperationsAtRequest,
              transactionsAtRequest: state.transactionsAtRequest,
              healthy:
                state.requested &&
                state.acknowledged &&
                state.nativeClosed &&
                code === 0 &&
                signal === null &&
                !instance.forcedKill &&
                state.errors.length === 0 &&
                state.pendingOperationsAtRequest === 0 &&
                state.transactionsAtRequest === 0,
              errors: Object.freeze([...state.errors]),
            }))
            state.resolveHandleClosed()
          }
        }
      }
      instance.closingHandles.clear()
      instance.handles.clear()
      instance.auxDispatchQueue.length = 0
      instance.inFlightAux = 0
      instance.resolveClosed()
    })

    this.updateRefState(instance)
    return instance
  }

  /** @internal */
  enqueueAuxDispatch(instance: SharedProcessInstance, dispatch: () => void): void {
    if (instance.stdioClosed || instance.exited) return
    if (instance.inFlightAux === 0) {
      instance.inFlightAux = 1
      dispatch()
      return
    }
    instance.auxDispatchQueue.push(dispatch)
  }

  /** @internal */
  releaseAuxSlot(instance: SharedProcessInstance): void {
    if (instance.inFlightAux > 0) instance.inFlightAux--
    if (instance.inFlightAux === 0 && !instance.closing && !instance.stdioClosed && !instance.exited) {
      const next = instance.auxDispatchQueue.shift()
      if (next) {
        instance.inFlightAux = 1
        next()
      }
    }
  }

  /** @internal */
  updateRefState(instance: SharedProcessInstance): void {
    if (instance.stdioClosed || instance.exited) return
    let needRef = instance.closing || instance.closingHandles.size > 0
    if (!needRef) {
      for (const client of instance.handles.values()) {
        if (client.pendingCount > 0) {
          needRef = true
          break
        }
      }
    }
    if (needRef) {
      instance.child.ref()
      instance.child.channel?.ref()
    } else {
      instance.child.unref()
      instance.child.channel?.unref()
    }
  }

  /** @internal */
  retireHostInstance(instance: SharedProcessInstance): Promise<void> {
    if (instance.closing || instance.stdioClosed) return instance.closedPromise
    instance.closing = true
    if (this.active === instance) this.active = null
    this.updateRefState(instance)
    instance.killTimer = setTimeout(() => this.forceKillInstance(instance), this.closeTimeoutMs)
    instance.killTimer.unref()
    try {
      if (instance.child.connected) {
        instance.child.send({ id: 0, op: 'closeHost', closeToken: instance.closeToken }, error => {
          if (error) {
            instance.errors.push(error.message)
            this.forceKillInstance(instance)
          }
        })
      } else {
        this.forceKillInstance(instance)
      }
    } catch (error) {
      instance.errors.push(error instanceof Error ? error.message : String(error))
      this.forceKillInstance(instance)
    }
    return instance.closedPromise
  }

  private forceKillInstance(instance: SharedProcessInstance): void {
    if (instance.stdioClosed || instance.exited) return
    instance.forcedKill = true
    try {
      if (!instance.child.kill()) instance.errors.push('Shared SQLite process termination was not accepted')
    } catch (error) {
      instance.errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  /** Explicitly shut down the shared host process (used in shutdown hooks and tests). */
  async closeHost(): Promise<void> {
    const clients = [...this.attached]
    await Promise.all(clients.map(c => c.closeWithReceipt().catch(() => {})))
    const current = this.active
    if (current) {
      await this.retireHostInstance(current)
    }
    await this.lastHostClosed.catch(() => {})
  }
}

/**
 * Virtual `@libsql/client` Client backed by a dedicated native SQLite handle inside
 * `SharedSqliteProcessHost`. Preserves the full epoch, transaction, idle-reclaim,
 * and `SqliteCloseReceipt` contract of `LocalSqliteProcessClient`.
 */
export class MultiplexedSqliteClient implements Client, SqliteCloseableClient {
  readonly protocol = 'file'
  readonly priority: SqliteClientPriority
  closed = false

  private readonly host: SharedSqliteProcessHost
  private readonly config: Config
  private readonly pragmas: string[]
  private readonly busyTimeoutMs: number
  private readonly closeTimeoutMs: number
  private readonly idleTimeoutMs: number

  private instance!: SharedProcessInstance
  private handleId = ''
  private lifecycle!: HandleLifecycle
  private sourceEpoch = 0
  private readonly receipts: SqliteCloseReceipt[] = []
  private pending = new Map<number, Pending>()
  private transactions = new Set<SharedProcessTransaction>()
  private sequence = 0
  private readiness: Promise<void> = Promise.resolve()
  private idleTimer?: ReturnType<typeof setTimeout>
  private hibernated = false

  get dataSourceEpoch(): number { return this.sourceEpoch }
  get isHibernated(): boolean { return this.hibernated }
  get currentHandleId(): string { return this.handleId }
  get pendingCount(): number { return this.pending.size }
  get transactionCount(): number { return this.transactions.size }
  get hostPid(): number | null { return this.instance && !this.instance.stdioClosed ? (this.instance.child.pid ?? null) : null }

  constructor(host: SharedSqliteProcessHost, config: Config, options: SharedSqliteClientOptions = {}) {
    if (!config.url.startsWith('file:')) {
      throw new Error('MultiplexedSqliteClient requires a file: database URL')
    }
    this.host = host
    this.priority = options.priority ?? 'aux'
    this.config = { ...config }
    delete this.config.fetch
    this.busyTimeoutMs = nonnegative(options.busyTimeoutMs, 5000)
    this.closeTimeoutMs = Math.max(1, nonnegative(options.closeTimeoutMs, 10_000))
    const isMemoryUrl = config.url === 'file::memory:' || config.url.startsWith('file::memory:?')
    this.idleTimeoutMs = isMemoryUrl ? 0 : nonnegative(options.idleTimeoutMs, 0)
    this.pragmas = options.inspectOnly
      ? ['PRAGMA query_only=ON']
      : [
          ...(options.preserveJournalMode ? [] : ['PRAGMA journal_mode=WAL']),
          'PRAGMA synchronous=NORMAL',
          `PRAGMA cache_size=-${nonnegative(options.cacheKb, 20000)}`,
          'PRAGMA temp_store=MEMORY',
          `PRAGMA mmap_size=${nonnegative(options.mmapBytes, 268435456)}`,
          `PRAGMA busy_timeout=${this.busyTimeoutMs}`,
          'PRAGMA foreign_keys=ON',
        ]
    registerLocalSqliteEpoch(this, () => this.sourceEpoch)
    this.host.attachClient(this)
    this.openHandle(options.readyAfter)
  }

  private openHandle(after: Promise<void> = Promise.resolve()): void {
    const instance = this.host.ensureProcess(after)
    this.instance = instance
    const handleId = this.host.allocateHandleId()
    this.handleId = handleId
    const combinedReadiness = Promise.all([instance.readiness.catch(() => {}), after.catch(() => {})]).then(() => {})
    this.readiness = combinedReadiness
    const epoch = (this.sourceEpoch = allocateLocalSqliteEpoch())

    let resolveHandleClosed!: () => void
    let resolveReceipt!: (value: SqliteCloseReceipt) => void
    const handleClosed = new Promise<void>(resolve => { resolveHandleClosed = resolve })
    const receipt = new Promise<SqliteCloseReceipt>(resolve => { resolveReceipt = resolve })

    const state: HandleLifecycle = {
      host: instance,
      handleId,
      epoch,
      token: randomUUID(),
      requested: false,
      acknowledged: false,
      nativeClosed: false,
      errors: [],
      pendingOperationsAtRequest: 0,
      transactionsAtRequest: 0,
      handleClosed,
      resolveHandleClosed,
      receipt,
      joinedReceipt: Promise.all([combinedReadiness.catch(() => {}), receipt]).then(([, value]) => value),
      resolveReceipt,
      settled: false,
    }
    this.lifecycle = state
    instance.handles.set(handleId, this)

    const initFailed = (error: Error | null) => {
      if (!error) return
      state.errors.push(error.message)
      if (this.handleId === handleId && !this.hibernated) {
        this.closed = true
        this.sourceEpoch = allocateLocalSqliteEpoch()
        this.failAll(error)
        this.host.detachClient(this)
      }
      this.settleHandleReceipt(state, { exited: true, exitCode: 1, signal: null, forcedKill: false })
    }

    void combinedReadiness.then(() => {
      if (this.handleId !== handleId || this.closed || this.hibernated || !instance.child.connected) return
      try {
        instance.child.send(
          {
            op: 'openHandle',
            handleId,
            args: [
              {
                modulePath: createRequire(import.meta.url).resolve('@libsql/client/sqlite3'),
                config: this.config,
                pragmas: this.pragmas,
                priority: this.priority,
              },
            ],
          },
          initFailed,
        )
      } catch (error) {
        initFailed(error as Error)
      }
    }, error => initFailed(error instanceof Error ? error : new Error(String(error))))

    this.host.updateRefState(instance)
    this.scheduleIdleRetire()
  }

  /** @internal */
  onHostMessage(instance: SharedProcessInstance, reply: HostReply): void {
    if (reply.fatal) {
      this.lifecycle.errors.push(reply.fatal.message)
      if (this.instance === instance && this.handleId === reply.handleId) {
        this.closed = true
        this.sourceEpoch = allocateLocalSqliteEpoch()
        this.failAll(fromError(reply.fatal))
        this.host.detachClient(this)
        this.settleHandleReceipt(this.lifecycle, { exited: true, exitCode: 1, signal: null, forcedKill: false })
      }
      return
    }
    if (this.instance !== instance || this.handleId !== reply.handleId) return
    const pending = this.pending.get(reply.id!)
    if (!pending) return
    this.pending.delete(reply.id!)
    if (pending.auxSlot) {
      const slot = pending.auxSlot
      pending.auxSlot = undefined
      this.host.releaseAuxSlot(slot)
    }
    if (pending.tx && reply.txClosed) {
      pending.tx.closed = true
      this.transactions.delete(pending.tx)
    }
    if (reply.error) pending.reject(fromError(reply.error))
    else pending.resolve(reply.value)
    if (!this.pending.size && !this.lifecycle.requested) {
      this.host.updateRefState(instance)
      this.scheduleIdleRetire()
    }
  }

  /** @internal */
  onHandleCloseControl(
    state: HandleLifecycle,
    control: { token?: string; nativeClosed: boolean; errors: string[] },
  ): void {
    if (!state.requested || control.token !== state.token) return
    if (
      typeof control.nativeClosed !== 'boolean' ||
      !Array.isArray(control.errors) ||
      control.errors.some(err => typeof err !== 'string')
    ) {
      state.errors.push('SQLite handle close control ACK had an invalid shape')
      return
    }
    state.acknowledged = true
    state.nativeClosed = control.nativeClosed
    state.errors.push(...control.errors)
    clearTimeout(state.closeTimer)
    state.host.closingHandles.delete(state.handleId)
    state.host.handles.delete(state.handleId)
    this.host.updateRefState(state.host)
    // Handle's native SQLite connections are confirmed closed and unlocked.
    // If this was the last attached client, host retirement runs concurrently and
    // we wait for host process exit so callers see zero lingering child processes.
    if (state.host.closing) {
      void state.host.closedPromise.then(() => {
        this.settleHandleReceipt(state, {
          exited: state.host.exited,
          exitCode: state.host.exitCode,
          signal: state.host.signal,
          forcedKill: state.host.forcedKill,
        })
      })
    } else {
      this.settleHandleReceipt(state, {
        exited: true,
        exitCode: 0,
        signal: null,
        forcedKill: false,
      })
    }
  }

  /** @internal */
  onHostClosedForHandle(
    state: HandleLifecycle,
    code: number | null,
    signal: NodeJS.Signals | null,
    forcedKill: boolean,
    hostErrors: string[],
  ): void {
    clearTimeout(state.closeTimer)
    if (hostErrors.length) state.errors.push(...hostErrors)
    this.settleHandleReceipt(state, { exited: true, exitCode: code, signal, forcedKill })
  }

  /** @internal */
  onHostError(instance: SharedProcessInstance, error: Error): void {
    if (this.instance !== instance) return
    this.lifecycle.errors.push(error.message)
    if (!this.hibernated && !this.closed) {
      this.sourceEpoch = allocateLocalSqliteEpoch()
      this.failAll(error)
    }
  }

  /** @internal */
  onHostExit(instance: SharedProcessInstance, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.instance !== instance) return
    if (!this.hibernated && !this.closed && !this.lifecycle.requested) {
      // Unexpected host crash: advance epoch and fail in-flight queries; next call auto-respawns.
      this.hibernated = true
      this.sourceEpoch = allocateLocalSqliteEpoch()
      this.failAll(failure(`Shared SQLite process exited unexpectedly (${signal ?? code})`, 'CLIENT_CLOSED'))
    }
  }

  private settleHandleReceipt(
    state: HandleLifecycle,
    outcome: { exited: boolean; exitCode: number | null; signal: NodeJS.Signals | null; forcedKill: boolean },
  ): void {
    if (state.settled) return
    state.settled = true
    clearTimeout(state.closeTimer)
    const healthy =
      state.requested &&
      state.acknowledged &&
      state.nativeClosed &&
      outcome.exited &&
      outcome.exitCode === 0 &&
      outcome.signal === null &&
      !outcome.forcedKill &&
      state.errors.length === 0 &&
      state.pendingOperationsAtRequest === 0 &&
      state.transactionsAtRequest === 0
    const receipt: SqliteCloseReceipt = Object.freeze({
      sourceEpoch: state.epoch,
      pid: state.host.child.pid ?? null,
      requested: state.requested,
      acknowledged: state.acknowledged,
      nativeClosed: state.nativeClosed,
      exited: outcome.exited,
      stdioClosed: true,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      forcedKill: outcome.forcedKill,
      pendingOperationsAtRequest: state.pendingOperationsAtRequest,
      transactionsAtRequest: state.transactionsAtRequest,
      healthy,
      errors: Object.freeze([...state.errors]),
    })
    this.receipts.push(receipt)
    state.resolveReceipt(receipt)
    state.resolveHandleClosed()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private scheduleIdleRetire(): void {
    this.clearIdleTimer()
    if (!this.idleTimeoutMs || this.closed || this.hibernated || this.pending.size > 0 || this.transactions.size > 0) {
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      this.retireForIdle()
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private retireForIdle(): void {
    if (this.closed || this.hibernated || this.pending.size > 0 || this.transactions.size > 0) return
    const state = this.lifecycle
    if (state.requested || state.settled) return
    this.hibernated = true
    this.sendCloseHandle(state)
  }

  private sendCloseHandle(state: HandleLifecycle): void {
    state.requested = true
    state.pendingOperationsAtRequest = this.pending.size
    state.transactionsAtRequest = this.transactions.size
    state.host.closingHandles.set(state.handleId, state)
    this.host.updateRefState(state.host)

    state.closeTimer = setTimeout(() => {
      state.errors.push('SQLite handle close timed out')
      state.host.closingHandles.delete(state.handleId)
      state.host.handles.delete(state.handleId)
      this.settleHandleReceipt(state, { exited: false, exitCode: null, signal: null, forcedKill: true })
    }, this.closeTimeoutMs)
    state.closeTimer.unref()

    try {
      if (state.host.child.connected) {
        state.host.child.send(
          { id: 0, op: 'closeHandle', handleId: state.handleId, closeToken: state.token },
          error => {
            if (error) {
              state.errors.push(error.message)
              this.settleHandleReceipt(state, { exited: true, exitCode: 1, signal: null, forcedKill: false })
            }
          },
        )
      } else {
        this.settleHandleReceipt(state, {
          exited: state.host.exited,
          exitCode: state.host.exitCode,
          signal: state.host.signal,
          forcedKill: state.host.forcedKill,
        })
      }
    } catch (error) {
      state.errors.push(error instanceof Error ? error.message : String(error))
      this.settleHandleReceipt(state, { exited: true, exitCode: 1, signal: null, forcedKill: false })
    }
  }

  private failAll(error: Error): void {
    for (const waiting of this.pending.values()) {
      if (waiting.auxSlot) {
        const slot = waiting.auxSlot
        waiting.auxSlot = undefined
        this.host.releaseAuxSlot(slot)
      }
      waiting.reject(error)
    }
    this.pending.clear()
    for (const tx of this.transactions) tx.closed = true
    this.transactions.clear()
  }

  call(op: string, args: unknown[] = [], tx?: SharedProcessTransaction): Promise<unknown> {
    if (this.closed) return Promise.reject(failure('The client is closed', 'CLIENT_CLOSED'))
    this.clearIdleTimer()
    if (this.hibernated) {
      this.hibernated = false
      const prior = Promise.all([this.readiness.catch(() => {}), this.lifecycle.handleClosed]).then(() => {})
      this.openHandle(prior)
    }
    const id = ++this.sequence
    const handleId = this.handleId
    const instance = this.instance
    const readiness = this.readiness
    const shouldThrottleAux = this.priority === 'aux' && !tx
    return new Promise((resolve, reject) => {
      const entry: Pending = { resolve, reject, tx }
      this.pending.set(id, entry)
      this.host.updateRefState(instance)
      const sendNow = () => {
        if (!this.pending.has(id)) {
          if (shouldThrottleAux) this.host.releaseAuxSlot(instance)
          return
        }
        if (shouldThrottleAux) entry.auxSlot = instance
        const failed = (error: Error | null) => {
          if (!error || !this.pending.has(id)) return
          this.pending.delete(id)
          if (entry.auxSlot) {
            const slot = entry.auxSlot
            entry.auxSlot = undefined
            this.host.releaseAuxSlot(slot)
          }
          if (!this.pending.size) {
            this.host.updateRefState(instance)
            this.scheduleIdleRetire()
          }
          reject(error)
        }
        try {
          instance.child.send({ id, handleId, op, args, ...(tx ? { txId: tx.id } : {}) }, failed)
        } catch (error) {
          failed(error as Error)
        }
      }
      void readiness.then(
        () => {
          if (!this.pending.has(id)) return
          if (shouldThrottleAux) {
            this.host.enqueueAuxDispatch(instance, sendNow)
          } else {
            sendNow()
          }
        },
        error => {
          if (!this.pending.delete(id)) return
          if (!this.pending.size) {
            this.host.updateRefState(instance)
            this.scheduleIdleRetire()
          }
          reject(error)
        },
      )
    })
  }

  execute(stmt: InStatement): Promise<ResultSet>
  execute(sql: string, args?: InArgs): Promise<ResultSet>
  async execute(stmt: InStatement, args?: InArgs): Promise<ResultSet> {
    return resultSet((await this.call('execute', [stmt, args])) as WireResult)
  }

  async batch(stmts: Array<InStatement | [string, InArgs?]>, mode?: TransactionMode): Promise<ResultSet[]> {
    return ((await this.call('batch', [stmts, mode])) as WireResult[]).map(resultSet)
  }

  async migrate(stmts: InStatement[]): Promise<ResultSet[]> {
    return ((await this.call('migrate', [stmts])) as WireResult[]).map(resultSet)
  }

  async executeMultiple(sql: string): Promise<void> {
    await this.call('executeMultiple', [sql])
  }

  async transaction(mode?: TransactionMode): Promise<Transaction> {
    const tx = new SharedProcessTransaction(this, (await this.call('transaction', [mode])) as number)
    this.transactions.add(tx)
    return tx
  }

  async sync(): Promise<Replicated> {
    return (await this.call('sync')) as Replicated
  }

  close(): void {
    this.clearIdleTimer()
    const state = this.lifecycle
    if (this.hibernated) {
      this.hibernated = false
      if (!this.closed) {
        this.closed = true
        this.sourceEpoch = allocateLocalSqliteEpoch()
        this.failAll(failure('The client is closed', 'CLIENT_CLOSED'))
        this.host.detachClient(this)
      }
      return
    }
    if (state.requested || state.settled) return
    this.closed = true
    this.sourceEpoch = allocateLocalSqliteEpoch()
    const pendingSnapshot = this.pending.size
    const txSnapshot = this.transactions.size
    this.failAll(failure('The client is closed', 'CLIENT_CLOSED'))
    state.pendingOperationsAtRequest = pendingSnapshot
    state.transactionsAtRequest = txSnapshot
    state.requested = true
    state.host.closingHandles.set(state.handleId, state)
    this.host.updateRefState(state.host)

    state.closeTimer = setTimeout(() => {
      state.errors.push('SQLite handle close timed out')
      state.host.closingHandles.delete(state.handleId)
      state.host.handles.delete(state.handleId)
      this.settleHandleReceipt(state, { exited: false, exitCode: null, signal: null, forcedKill: true })
    }, this.closeTimeoutMs)
    state.closeTimer.unref()

    try {
      if (state.host.child.connected) {
        state.host.child.send(
          { id: 0, op: 'closeHandle', handleId: state.handleId, closeToken: state.token },
          error => {
            if (error) {
              state.errors.push(error.message)
              this.settleHandleReceipt(state, { exited: true, exitCode: 1, signal: null, forcedKill: false })
            }
          },
        )
      } else {
        this.settleHandleReceipt(state, {
          exited: state.host.exited,
          exitCode: state.host.exitCode,
          signal: state.host.signal,
          forcedKill: state.host.forcedKill,
        })
      }
    } catch (error) {
      state.errors.push(error instanceof Error ? error.message : String(error))
      this.settleHandleReceipt(state, { exited: true, exitCode: 1, signal: null, forcedKill: false })
    }

    // Detach AFTER sending closeHandle so if this is the final client,
    // closeHost is ordered strictly after closeHandle over the same IPC channel.
    this.host.detachClient(this)
  }

  closeWithReceipt(): Promise<SqliteCloseReceipt> {
    const state = this.lifecycle
    this.close()
    return state.joinedReceipt
  }

  getCloseReceipts(): readonly SqliteCloseReceipt[] {
    return Object.freeze([...this.receipts])
  }

  reconnect(): void {
    const prevState = this.lifecycle
    this.clearIdleTimer()
    if (!this.hibernated && !prevState.requested && !prevState.settled) {
      this.failAll(failure('The client is closed', 'CLIENT_CLOSED'))
      this.sendCloseHandle(prevState)
    }
    this.hibernated = false
    this.closed = false
    this.host.attachClient(this)
    const prior = Promise.all([this.readiness.catch(() => {}), prevState.handleClosed]).then(() => {})
    this.openHandle(prior)
  }

  whenClosed(): Promise<void> {
    return Promise.all([this.readiness.catch(() => {}), this.lifecycle.handleClosed]).then(() => {})
  }
}

class SharedProcessTransaction implements Transaction {
  closed = false
  constructor(private readonly client: MultiplexedSqliteClient, readonly id: number) {}
  private async invoke(op: string, args: unknown[] = []): Promise<unknown> {
    if (this.closed) throw failure('The transaction is closed', 'TRANSACTION_CLOSED')
    return this.client.call(op, args, this)
  }
  execute(stmt: InStatement): Promise<ResultSet>
  execute(sql: string, args?: InArgs): Promise<ResultSet>
  async execute(stmt: InStatement, args?: InArgs): Promise<ResultSet> {
    return resultSet((await this.invoke('execute', [stmt, args])) as WireResult)
  }
  async batch(stmts: Array<InStatement | [string, InArgs?]>): Promise<ResultSet[]> {
    return ((await this.invoke('batch', [stmts])) as WireResult[]).map(resultSet)
  }
  async executeMultiple(sql: string): Promise<void> {
    await this.invoke('executeMultiple', [sql])
  }
  async commit(): Promise<void> {
    await this.invoke('commit')
    this.closed = true
  }
  async rollback(): Promise<void> {
    await this.invoke('rollback')
    this.closed = true
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    void this.client.call('txClose', [], this).catch(() => {})
  }
}

export const defaultSharedSqliteHost = new SharedSqliteProcessHost()

export function isSharedSqliteProcessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.AETHER_SQLITE_SHARED_PROCESS ?? '').trim().toLowerCase()
  return raw !== '0' && raw !== 'false' && raw !== 'off'
}

/**
 * Open a local SQLite client routed through the shared multi-database SQLite process
 * by default, or fall back to an isolated `LocalSqliteProcessClient` when explicitly
 * disabled via `AETHER_SQLITE_SHARED_PROCESS=0`.
 */
export function openEngineSqliteClient(
  config: Config,
  options: SharedSqliteClientOptions = {},
): Client & SqliteCloseableClient {
  if (!isSharedSqliteProcessEnabled()) {
    return new LocalSqliteProcessClient(config, options)
  }
  return defaultSharedSqliteHost.openClient(config, options)
}

export function getSharedSqliteHostStats(): SharedSqliteHostStats {
  return defaultSharedSqliteHost.getStats()
}

export function closeSharedSqliteHost(): Promise<void> {
  return defaultSharedSqliteHost.closeHost()
}
