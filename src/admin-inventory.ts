import type { KeyFile, KeyFileName } from './admin-key-file.js'
import { findSavedKey } from './admin-key-file.js'
import { bootstrapReceipts, ownerReceipt, tenantReceipt } from './api/http/admin/bootstrap-state.js'
import { OWNER_ROLE } from './api/http/admin/rbac-contract.js'
import { hasTable, type Reader } from './admin-operator.js'

interface Owner { id: string; name: string; hashes: string[] }
interface Tenant { id: string; eligible: boolean; hash: string | null }
export interface Inventory { owners: Owner[]; original?: string; hadOwner: boolean; tenant?: Tenant; hadTenant: boolean }
/** A read-only projection, also recomputed under the write locks immediately before issuing a key. */
export async function inventory(admin: Reader | undefined, main: Reader): Promise<Inventory> {
  const receipts = admin && await hasTable(admin,'admin_schema') ? await bootstrapReceipts(admin) : new Set<string>()
  const owners = new Map<string,Owner>()
  let hadOwner = receipts.has(ownerReceipt), original: string | undefined
  if (admin && await hasTable(admin,'admin_members')) {
    hadOwner ||= !!(await admin.execute('SELECT 1 FROM admin_members LIMIT 1')).rows.length
    const rows = (await admin.execute({sql:`SELECT m.id,m.name,c.key_hash FROM admin_members m
      LEFT JOIN admin_credentials c ON c.member_id=m.id AND c.revoked_at IS NULL
      WHERE m.enabled=1 AND m.role_id=? ORDER BY m.id,c.id`,args:[OWNER_ROLE]})).rows
    for (const r of rows) {
      const id = String(r.id), owner = owners.get(id) ?? {id,name:String(r.name),hashes:[]}
      if (typeof r.key_hash === 'string') owner.hashes.push(r.key_hash)
      owners.set(id,owner)
    }
    if (owners.size > 1 && await hasTable(admin,'admin_audit')) {
      const row = (await admin.execute({sql:`SELECT a.target_id FROM admin_audit a JOIN admin_members m ON m.id=a.target_id
        WHERE a.action IN ('offline.setup','offline.recovery.create','offline.owner.issue') AND a.outcome='success' AND m.enabled=1 AND m.role_id=? ORDER BY a.id LIMIT 1`,args:[OWNER_ROLE]})).rows[0]
      if (row) original = String(row.target_id)
    }
  }
  let tenant: Tenant | undefined
  if (await hasTable(main,'users')) {
    const eligible = await hasTable(main,'account_children') ? 'NOT EXISTS(SELECT 1 FROM account_children c WHERE c.child_id=u.id)' : '1'
    const row = (await main.execute(`SELECT u.id,u.api_key_hash,${eligible} AS eligible FROM users u WHERE u.tenant_id='default'`)).rows[0]
    if (row) tenant = {id:String(row.id),eligible:!!row.eligible,hash:typeof row.api_key_hash==='string' ? row.api_key_hash : null}
  }
  return {owners:[...owners.values()], original, hadOwner, tenant, hadTenant:!!tenant || receipts.has(tenantReceipt)}
}

export interface Reissue { kind: KeyFileName; id: string | null; name: string; hashes: string[] }
export type AccessPlan = {state:'saved'; file:KeyFile} | {state:'skip'; reason:string} | {state:'choose'; owners:Owner[]} | {state:'issue'; change:Reissue}
export async function accessPlan(inv: Inventory, kind: KeyFileName, rotate: boolean, member?: string): Promise<AccessPlan> {
  let change: Reissue
  if (kind === 'admin') {
    if (!inv.hadOwner) return {state:'skip',reason:'尚未创建后台管理员，请运行 admin setup。'}
    if (member && !inv.owners.some(o => o.id === member)) return {state:'skip',reason:'指定成员不是已启用的主管理员；不修改成员角色或启用状态。'}
    const selected = member ? inv.owners.filter(o => o.id === member) : inv.owners
    if (!selected.length) {
      // No enabled owner remains: explicitly propose a NEW emergency identity. Never enable a disabled person.
      change = {kind,id:null,name:'应急后台管理员',hashes:[]}
    } else {
      const candidates = await Promise.all(selected.map(async owner => ({owner,file:rotate ? undefined : await findSavedKey(kind,owner.hashes)})))
      const missing = candidates.filter(item => !item.file)
      if (!missing.length) return {state:'saved',file:candidates[0].file!}
      if (missing.length > 1 && !member) return {state:'choose',owners:missing.map(item => item.owner)}
      const owner = missing[0].owner
      change = {kind,id:owner.id,name:owner.name,hashes:owner.hashes}
    }
  } else {
    const user=inv.tenant
    if (!user) return {state:'skip',reason:inv.hadTenant ? '原默认租户记录已缺失。请从数据备份恢复，不能用新账号冒充原账号。' : '尚未创建默认租户，请运行 admin setup。'}
    if (!user.eligible) return {state:'skip',reason:'默认租户记录属于子账号，不会将其提升为管理员。请核对数据备份。'}
    change={kind,id:user.id,name:'默认租户管理员',hashes:user.hash ? [user.hash] : []}
    if (!rotate) {const file = await findSavedKey(kind,change.hashes); if (file) return {state:'saved',file}}
  }
  return {state:'issue',change}
}
