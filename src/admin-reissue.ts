import { randomBytes, randomUUID } from 'node:crypto'
import { credentialWasRecorded } from './admin-bootstrap.js'
import { saveNewKey, type KeyFile } from './admin-key-file.js'
import { accessPlan, inventory, type Reissue } from './admin-inventory.js'
import { hasTable, OperatorError } from './admin-operator.js'
import { AdminRbacStore, digestAdminKey, inspectOfflinePrimary, managementDatabasePath, newAdminKey, nowIso } from './api/http/admin/rbac-storage.js'
import { rememberBootstrap, tenantReceipt } from './api/http/admin/bootstrap-state.js'
import { OWNER_ROLE } from './api/http/admin/rbac-contract.js'
import { LocalSqliteProcessClient } from './storage/sqlite/local-process-client.js'
import { up as prepareAuditOutbox } from './storage/sqlite/migrations/035_account_admin_audit.js'

/** Called only after the operator has seen and accepted the exact change, never from an HTTP route. */
export async function reissue(primary: string, expected: Reissue, rotate: boolean, member?: string): Promise<KeyFile> {
  await inspectOfflinePrimary(primary)
  const db = new LocalSqliteProcessClient({url:'file:'+encodeURIComponent(primary)}, {cacheKb:1024,mmapBytes:0})
  let store: AdminRbacStore | undefined, file: Awaited<ReturnType<typeof saveNewKey>> | undefined, committed=false
  const kind=expected.kind, sidecar=managementDatabasePath(primary)
  try {
    store = new AdminRbacStore(sidecar,undefined,db)
    await store.offlineReissue(kind,async (admin,audit) => {
      const main=await db.transaction('write')
      try {
        const plan=await accessPlan(await inventory(admin,main),kind,rotate,member)
        if (plan.state!=='issue' || JSON.stringify(plan.change)!==JSON.stringify(expected)) throw new OperatorError('确认期间账号、密钥或备份已变化。未执行该项，请重新查看状态。')
        const key=kind==='admin' ? newAdminKey() : randomBytes(32).toString('base64url'), hash=digestAdminKey(key)
        // Secure a durable private copy before invalidating anything. Exclusive create never overwrites an original.
        file=await saveNewKey(kind,key)
        if (kind==='admin') {
          const id=expected.id ?? randomUUID(), now=nowIso()
          if (!expected.id) await admin.execute({sql:'INSERT INTO admin_members(id,name,role_id,enabled,created_at,updated_at) VALUES(?,?,?,1,?,?)',args:[id,expected.name,OWNER_ROLE,now,now]})
          await admin.execute({sql:'UPDATE admin_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL',args:[now,id]})
          await admin.execute({sql:'INSERT INTO admin_credentials(id,member_id,key_hash,created_at) VALUES(?,?,?,?)',args:[randomUUID(),id,hash,now]})
          await audit(id)
        } else {
          const id=expected.id!, old=expected.hashes[0]
          if (old && await hasTable(main,'account_profiles')) await main.execute({sql:'UPDATE account_profiles SET recovery_hash=NULL WHERE user_id=? AND recovery_hash=?',args:[id,old]})
          if ((await main.execute({sql:"UPDATE users SET api_key_hash=? WHERE id=? AND tenant_id='default'",args:[hash,id]})).rowsAffected!==1) throw new OperatorError('默认租户已变化，未替换凭据。')
          await rememberBootstrap(admin,tenantReceipt)
          await prepareAuditOutbox(main); await audit(id,main)
          await main.commit(); committed=true
        }
      } finally {try {if (!main.closed) await main.rollback()} finally {main.close()}}
    })
    committed=true
    if (kind==='default-tenant-admin') await store.syncAccountAudit().catch(()=>{/* The durable business outbox will be retried. */})
    return file!
  } catch (error) {
    if (file && (committed || await credentialWasRecorded(kind==='admin' ? sidecar : primary,kind,file.key))) return file
    await file?.discard(); throw error
  } finally { try {await store?.close()} finally {await db.closeWithReceipt()} }
}
