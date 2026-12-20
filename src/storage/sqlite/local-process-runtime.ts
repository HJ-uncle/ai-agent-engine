/** Fixed child-process program, emitted by tsc without a loader or copied asset. */
export const LOCAL_SQLITE_PROCESS = String.raw`
let db
let nativeDb
let roDb
let roNativeDb
let roInitMeta = null
let Sqlite3Transaction
let intMode
let pragmas = []
let configured = false
let active = null
let busy = false
let roBusy = false
let closing = false
let disposed = false
let shutdownPromise
const closeErrors = []
const queue = []
const roQueue = []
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
const error = (message, code) => Object.assign(new Error(message), { code })
const wireError = value => ({
  name: value?.name || 'Error', message: value?.message || String(value), code: value?.code,
  extendedCode: value?.extendedCode, rawCode: value?.rawCode, statementIndex: value?.statementIndex,
})
// IPC send completion is part of the close protocol. process.exit() immediately
// after enqueueing a reply can lose its ACK even when SQLite closed correctly.
const send = value => new Promise(resolve => {
  if (!process.connected) { resolve(false); return }
  try { process.send(value, cause => resolve(!cause)) } catch { resolve(false) }
})
function disposeNative() {
  if (disposed) return
  disposed = true
  try { active?.tx.close() } catch (cause) { closeErrors.push(wireError(cause).message) }
  active = null
  try { roDb?.close() } catch (cause) { closeErrors.push(wireError(cause).message) }
  try { if (roNativeDb?.open) roNativeDb.close() } catch (cause) { closeErrors.push(wireError(cause).message) }
  if (roNativeDb && roNativeDb.open !== false) closeErrors.push('Native SQLite read-only connection did not confirm closure')
  roDb = null
  roNativeDb = null
  try { db?.close() } catch (cause) { closeErrors.push(wireError(cause).message) }
  try { if (nativeDb?.open) nativeDb.close() } catch (cause) { closeErrors.push(wireError(cause).message) }
  if (nativeDb && nativeDb.open !== false) closeErrors.push('Native SQLite connection did not confirm closure')
}
function shutdown(code = 1) {
  if (shutdownPromise) return shutdownPromise
  closing = true
  disposeNative()
  shutdownPromise = Promise.resolve().then(() => process.exit(closeErrors.length ? 1 : code))
  return shutdownPromise
}
// A vanished owner is cleanup, not an acknowledged normal shutdown.
process.on('disconnect', () => { void shutdown(1) })
const result = value => ({
  columns: value.columns, columnTypes: value.columnTypes, rowsAffected: value.rowsAffected,
  lastInsertRowid: value.lastInsertRowid,
  rows: value.rows.map(row => Array.from({ length: row.length }, (_, index) => row[index])),
})
async function initReadOnlyConnection() {
  if (roDb || !roInitMeta || roInitMeta.memory || roInitMeta.hasSyncUrl) return
  let candidateNative = null
  try {
    const modeRes = await db.execute('PRAGMA journal_mode')
    const mode = String(modeRes?.rows?.[0]?.[0] ?? '').toLowerCase()
    if (mode !== 'wal') return
    const { NativeDatabase, Sqlite3Client, filename, options } = roInitMeta
    candidateNative = new NativeDatabase(filename, options)
    const candidateDb = new Sqlite3Client(filename, options, candidateNative, intMode)
    await candidateDb.execute('PRAGMA query_only=ON')
    for (const sql of pragmas) {
      if (/^PRAGMA\s+(?:cache_size|temp_store|busy_timeout)\s*=/i.test(sql.trim())) {
        await candidateDb.execute(sql)
      }
    }
    roNativeDb = candidateNative
    roDb = candidateDb
  } catch {
    try { if (candidateNative?.open) candidateNative.close() } catch {}
    roNativeDb = null
    roDb = null
  }
}
async function configure() {
  if (configured) return
  // One physical connection is reused by statements and interactive transactions.
  for (const sql of pragmas) await db.execute(sql)
  await initReadOnlyConnection()
  configured = true
}
function finishTransaction() { active = null }
async function handle(request) {
  const { op, args = [], txId } = request
  if (op === 'close') {
    closing = true
    for (const waiting of queue.splice(0)) await send({ id: waiting.id, error: wireError(error('The client is closed', 'CLIENT_CLOSED')) })
    for (const waiting of roQueue.splice(0)) await send({ id: waiting.id, error: wireError(error('The client is closed', 'CLIENT_CLOSED')) })
    disposeNative()
    return { token: request.closeToken, nativeClosed: (!nativeDb || nativeDb.open === false) && (!roNativeDb || roNativeDb.open === false), errors: closeErrors }
  }
  if (txId) {
    if (!active || active.id !== txId) throw error('The transaction is closed', 'TRANSACTION_CLOSED')
    const tx = active.tx
    try {
      if (op === 'execute') return result(await tx.execute(...args))
      if (op === 'batch') return (await tx.batch(...args)).map(result)
      if (op === 'executeMultiple') return await tx.executeMultiple(...args)
      if (op === 'commit') return await tx.commit()
      if (op === 'rollback') return await tx.rollback()
      if (op === 'txClose') return tx.close()
      throw error('Unknown transaction operation', 'CLIENT_INVALID_OPERATION')
    } finally { if (tx.closed) finishTransaction() }
  }
  await configure()
  if (op === 'execute') return result(await db.execute(...args))
  if (op === 'batch') return (await db.batch(...args)).map(result)
  if (op === 'migrate') return (await db.migrate(...args)).map(result)
  if (op === 'executeMultiple') return await db.executeMultiple(...args)
  if (op === 'sync') return await db.sync()
  if (op === 'transaction') {
    const mode = args[0] ?? 'write'
    const begin = { write: 'BEGIN IMMEDIATE', read: 'BEGIN TRANSACTION READONLY', deferred: 'BEGIN DEFERRED' }[mode]
    if (!begin) throw error('Unknown transaction mode', 'UNKNOWN_TRANSACTION_MODE')
    await db.execute(begin)
    // Client.transaction() detaches the connection and leaves its release to GC.
    // Keep ownership here and reuse the driver's transaction/result/error adapters.
    const tx = new Sqlite3Transaction(nativeDb, intMode)
    active = { id: request.id, tx }
    return request.id
  }
  throw error('Unknown client operation', 'CLIENT_INVALID_OPERATION')
}
async function roDrain() {
  if (roBusy || closing || !roDb || !roQueue.length) return
  roBusy = true
  const request = roQueue.shift()
  try {
    const value = result(await roDb.execute(...(request.args || [])))
    await send({ id: request.id, value })
  } catch (cause) {
    await send({ id: request.id, error: wireError(cause) })
  } finally {
    roBusy = false
    if (!closing) void roDrain()
  }
}
async function drain() {
  if (busy || closing) return
  // Let the transaction owner bypass unrelated queued writes to reach COMMIT.
  const index = active ? queue.findIndex(item => item.op === 'close' || item.txId === active.id) : 0
  if (index < 0 || !queue.length) return
  busy = true
  const request = queue.splice(index, 1)[0]
  let closeAckSent = false
  try {
    const value = await handle(request)
    if (request.op === 'close') closeAckSent = await send({ id: request.id, closeControl: value })
    else await send({ id: request.id, value, txClosed: request.txId ? active?.id !== request.txId : undefined })
  } catch (cause) {
    await send({ id: request.id, error: wireError(cause), txClosed: request.txId ? active?.id !== request.txId : undefined })
  } finally {
    busy = false
    if (closing) await shutdown(closeAckSent ? 0 : 1)
    else void drain()
  }
}
process.on('message', request => {
  if (request.op === 'init') {
    if (db || closing) return
    try {
      const { modulePath, config, pragmas: settings } = request.args[0]
      const { createRequire } = require('node:module')
      const requireClient = createRequire(modulePath)
      const { Sqlite3Client, Sqlite3Transaction: Transaction } = require(modulePath)
      const NativeDatabase = requireClient('libsql')
      const { expandConfig, isInMemoryConfig } = requireClient('@libsql/core/config')
      if (typeof Sqlite3Client !== 'function' || typeof Transaction !== 'function') {
        throw error('Installed libsql client does not expose its SQLite adapters', 'CLIENT_INCOMPATIBLE')
      }
      const expanded = expandConfig(config, true)
      if (expanded.scheme !== 'file') throw error('Local SQLite requires a file: URL', 'URL_SCHEME_NOT_SUPPORTED')
      const authority = expanded.authority
      if (authority && (!['', 'localhost'].includes(authority.host.toLowerCase()) ||
          authority.port !== undefined || authority.userinfo !== undefined)) {
        throw error('Invalid host, port, or credentials in file URL', 'URL_INVALID')
      }
      const memory = isInMemoryConfig(expanded)
      if (memory && expanded.syncUrl) throw error('Embedded replica requires a file database', 'URL_INVALID')
      const filename = memory ? expanded.scheme + ':' + expanded.path : expanded.path
      const options = { authToken: expanded.authToken, encryptionKey: expanded.encryptionKey,
        remoteEncryptionKey: expanded.remoteEncryptionKey, syncUrl: expanded.syncUrl,
        syncPeriod: expanded.syncInterval, readYourWrites: expanded.readYourWrites,
        offline: expanded.offline, timeout: expanded.timeout }
      nativeDb = new NativeDatabase(filename, options)
      intMode = expanded.intMode
      db = new Sqlite3Client(filename, options, nativeDb, intMode)
      roInitMeta = { NativeDatabase, Sqlite3Client, filename, options, memory, hasSyncUrl: Boolean(expanded.syncUrl) }
      Sqlite3Transaction = Transaction
      pragmas = settings
    } catch (cause) {
      void send({ fatal: wireError(cause) }).then(() => shutdown(1))
    }
    return
  }
  if (closing) { void send({ id: request.id, error: wireError(error('The client is closed', 'CLIENT_CLOSED')) }); return }
  if (configured && roDb && (active || busy || queue.length > 0) && !request.txId && request.op === 'execute' && isReadOnlyQuery(request.args && request.args[0])) {
    roQueue.push(request)
    void roDrain()
    return
  }
  queue.push(request)
  void drain()
})
`
