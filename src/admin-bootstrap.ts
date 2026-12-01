import { randomBytes, randomUUID } from 'node:crypto'
import type { Transaction } from '@libsql/client'
import { activeOwnerKeys, AdminRbacStore, digestAdminKey, inspectOfflinePrimary, managementDatabasePath, memberName, newAdminKey, nowIso } from './api/http/admin/rbac-storage.js'
import { bootstrapReceipts, ownerReceipt, rememberBootstrap, tenantReceipt } from './api/http/admin/bootstrap-state.js'
import { OWNER_ROLE } from './api/http/admin/rbac-contract.js'
import { findSavedKey, saveNewKey, type KeyFile, type KeyFileName } from './admin-key-file.js'
import { LocalSqliteProcessClient } from './storage/sqlite/local-process-client.js'
import { prepareLiteAccounts } from './storage/sqlite/lite-accounts.js'

interface IdentityState { initialized: boolean; hashes: string[] }
export type BootstrapResult = { state: 'created'; file: KeyFile } | { state: 'existing'; file?: KeyFile } | { state: 'blocked' }

async function identityStates(admin: Transaction, primary: Transaction): Promise<Record<KeyFileName, IdentityState>> {
  const markers = await bootstrapReceipts(admin)
  const owners = (await admin.execute({sql:activeOwnerKeys,args:[OWNER_ROLE]})).rows.map(r => String(r.key_hash))
  // Older deployments have no receipt. A disabled member is still an existing member.
  const hadMember = !!(await admin.execute('SELECT 1 FROM admin_members LIMIT 1')).rows.length
  const tables = new Set((await primary.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('users','account_children')")).rows.map(r=>r.name))
  const eligible = tables.has('account_children') ? 'NOT EXISTS (SELECT 1 FROM account_children c WHERE c.child_id=u.id)' : '1'
  const user = tables.has('users') ? (await primary.execute(`SELECT u.api_key_hash, ${eligible} AS eligible FROM users u WHERE u.tenant_id='default'`)).rows[0] : undefined
  // Adopt existing records without modifying them, including legacy accounts that have no usable key.
  if (user && !markers.has(tenantReceipt)) await rememberBootstrap(admin, tenantReceipt)
  return { admin:{initialized:markers.has(ownerReceipt)||hadMember, hashes:owners},
    'default-tenant-admin':{initialized:markers.has(tenantReceipt)||!!user, hashes:user?.eligible && typeof user.api_key_hash==='string' ? [user.api_key_hash] : []} }
}

// If a worker stopped between COMMIT and its acknowledgement, never discard the only copy
// based on that transport error. An unreadable ledger leaves the private file untouched.
export async function credentialWasRecorded(filename: string, kind: KeyFileName, key: string): Promise<boolean> {
  const reader = new LocalSqliteProcessClient({url:'file:'+encodeURIComponent(filename)}, {inspectOnly:true})
  try {
    const table = kind === 'admin' ? 'admin_credentials' : 'users'
    if (!(await reader.execute({sql:"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",args:[table]})).rows.length) return false
    const sql = kind === 'admin' ? 'SELECT 1 FROM admin_credentials WHERE key_hash=?' : "SELECT 1 FROM users WHERE tenant_id='default' AND api_key_hash=?"
    return !!(await reader.execute({sql,args:[digestAdminKey(key)]})).rows.length
  } finally { await reader.closeWithReceipt() }
}

/** First-time issuer. All creation modes use the same bootstrap decision under the locks;
 * a missing backup, a new output path, or zero usable owners is never proof of a fresh instance. */
export async function bootstrapCredential(primary: string, kind: KeyFileName, output?: string, name = '运维后台管理员'): Promise<BootstrapResult> {
  const schema = await inspectOfflinePrimary(primary)
  const store = new AdminRbacStore(managementDatabasePath(primary))
  const db = new LocalSqliteProcessClient({url:'file:'+encodeURIComponent(primary)}, {cacheKb:1024,mmapBytes:0})
  let file: Awaited<ReturnType<typeof saveNewKey>> | undefined, committed = false
  try {
    // Same lock order as online account management: management first, business second.
    const result = await store.offlineBootstrap<BootstrapResult>(async (admin, record) => {
      const tx = await db.transaction('write')
      try {
        const states = await identityStates(admin,tx), current = states[kind]
        if (current.initialized) return {state:'existing', file:await findSavedKey(kind,current.hashes)}
        const other = kind === 'admin' ? 'default-tenant-admin' : 'admin'
        if (states[other].initialized && !await findSavedKey(other,states[other].hashes)) return {state:'blocked'}

        if (kind === 'admin') {
          const id = randomUUID(), now = nowIso(), key = newAdminKey()
          await admin.execute({sql:'INSERT INTO admin_members(id,name,role_id,enabled,created_at,updated_at) VALUES(?,?,?,1,?,?)',args:[id,memberName(name),OWNER_ROLE,now,now]})
          await admin.execute({sql:'INSERT INTO admin_credentials(id,member_id,key_hash,created_at) VALUES(?,?,?,?)',args:[randomUUID(),id,digestAdminKey(key),now]})
          file = await saveNewKey(kind,key,output)
          record({targetId:id,after:{roleId:OWNER_ROLE,enabled:true}})
        } else {
          if (schema === 'coordination') await prepareLiteAccounts(tx)
          const key = randomBytes(32).toString('base64url')
          await tx.execute({sql:"INSERT INTO users(id,tenant_id,api_key_hash,external_id,created_at) VALUES(?,'default',?,'default',unixepoch())",args:[randomBytes(16).toString('hex'),digestAdminKey(key)]})
          file = await saveNewKey(kind,key,output)
        }
        if (kind === 'default-tenant-admin') {
          await rememberBootstrap(admin, tenantReceipt)
          await tx.commit(); committed = true
        }
        return {state:'created',file}
      } finally {
        try { if (!tx.closed) await tx.rollback() } finally { tx.close() }
      }
    })
    committed = true // Management transaction has acknowledged the owner credential, if any.
    return result
  } catch (error) {
    // The tenant identity commits in its business database before management audit. Its own
    // row also seals bootstrap, even if the management commit or close subsequently fails.
    if (file && (committed || await credentialWasRecorded(kind === 'admin' ? store.filename : primary, kind, file.key))) {
      committed = true
      return {state:'created',file}
    }
    await file?.discard()
    throw error
  } finally {
    const closed = await Promise.allSettled([store.close(), db.closeWithReceipt().then(receipt => { if (!receipt.healthy) throw new Error('SQLite close failed') })])
    if (!committed && closed.some(r => r.status==='rejected')) throw new Error('SQLite close failed')
  }
}
