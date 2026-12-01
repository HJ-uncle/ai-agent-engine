import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Client, Transaction } from '@libsql/client'
import { LocalSqliteProcessClient } from '../../../storage/sqlite/local-process-client.js'
import { bootstrapReceipts, hasDefaultTenant, installBootstrapReceipts, rememberBootstrap, tenantReceipt } from './bootstrap-state.js'
import { ADMIN_KEY_PREFIX, ADMIN_PERMISSIONS, ALL_ADMIN_PERMISSIONS, AUDITOR_ROLE, OWNER_ROLE, VIEWER_ROLE, type AdminMe, type AdminPermission } from './rbac-contract.js'

export class AdminHttpError extends Error {
  constructor(readonly status: number, message: string, readonly reason: string = 'invalid_request') { super(message) }
}
export type AdminProof = { kind: 'desktop'; id: 'desktop:local'; active: () => boolean } | { kind: 'recovery'; id: string } | { kind: 'key'; digest: string }
export interface AdminActor extends AdminMe { credentialId: string | null }
export interface AuditState { limit?: number; roleId?: string; enabled?: boolean; permissions?: AdminPermission[] }
export interface AuditChange { targetId?: string; memberId?: string; fields?: string[]; before?: AuditState; after?: AuditState }
export interface AdminOperation { permission?: AdminPermission; action: string; targetId: string | null; requestId: string }
export type AdminTask<T> = (tx: Transaction, actor: AdminActor, record: (change: AuditChange) => void) => T | Promise<T>
export const digestAdminKey = (value: string) => createHash('sha256').update(value).digest('hex')
export const nowIso = () => new Date().toISOString()
export const newAdminKey = () => ADMIN_KEY_PREFIX + randomBytes(32).toString('base64url')
export function managementDatabasePath(primaryPath: string): string {
  const main = fs.realpathSync(path.resolve(primaryPath))
  if (!fs.statSync(main).isFile()) throw new Error('主数据库不是文件')
  return main + '.admin.sqlite'
}
export function publicActor({ id, name, roleId, roleName, permissions, recovery }: AdminActor): AdminMe { return { id, name, roleId, roleName, permissions, recovery } }
export function recoveryActor(id: string): AdminActor { return { id, name: '默认租户恢复管理员', roleId: OWNER_ROLE, roleName: '主管理员', permissions: [...ALL_ADMIN_PERMISSIONS], recovery: true, credentialId: null } }
function desktopActor(proof: Extract<AdminProof, {kind:'desktop'}>): AdminActor {
  if (!proof.active()) throw new AdminHttpError(401, '本机管理窗口已关闭。', 'invalid_credential')
  return { ...recoveryActor(proof.id), name: '本机桌面管理员', recovery: false }
}
export function readPermissions(value: unknown): AdminPermission[] {
  const parsed: unknown = JSON.parse(String(value))
  if (!Array.isArray(parsed) || !parsed.every(k => typeof k === 'string' && Object.hasOwn(ADMIN_PERMISSIONS, k))) throw new Error('Invalid stored management role')
  return parsed as AdminPermission[]
}
export function memberName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || /aether_(?:admin|activate)_/i.test(value)) throw new AdminHttpError(400, '名称须为 1 至 80 个可显示字符。')
  return value.trim()
}
export const managementId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value) && !/aether_(?:admin|activate)_/i.test(value)
const coreSchema = [
  `CREATE TABLE IF NOT EXISTS admin_schema(id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS admin_roles(id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, permissions TEXT NOT NULL, builtin INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_members(id TEXT PRIMARY KEY, name TEXT NOT NULL, role_id TEXT NOT NULL REFERENCES admin_roles(id) ON DELETE RESTRICT, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS admin_members_role ON admin_members(role_id,enabled)`,
  `CREATE TABLE IF NOT EXISTS admin_credentials(id TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES admin_members(id) ON DELETE CASCADE, key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, revoked_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS admin_keys_member ON admin_credentials(member_id, revoked_at, created_at)`,
  `CREATE TABLE IF NOT EXISTS admin_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor_id TEXT NOT NULL, actor_name TEXT NOT NULL, role_id TEXT NOT NULL, action TEXT NOT NULL,target_id TEXT,outcome TEXT NOT NULL,reason TEXT,request_id TEXT NOT NULL,changes TEXT)`,
  `CREATE TABLE IF NOT EXISTS admin_account_pending_receipts(event_id TEXT PRIMARY KEY)`,
  `CREATE INDEX IF NOT EXISTS admin_audit_outcomes ON admin_audit(outcome,id)`,
  `CREATE TRIGGER IF NOT EXISTS admin_audit_retention AFTER INSERT ON admin_audit WHEN NEW.id % 256=0 BEGIN DELETE FROM admin_audit WHERE id <= NEW.id-100000; END`,
]
function auditValues(actor: AdminActor | null, op: AdminOperation, outcome: 'success' | 'denied' | 'failed', reason: string | null, change?: AuditChange) {
  // Never serialize requests, headers, key digests or arbitrary rule/member payloads. Values below are internal identifiers and allowlisted state only.
  const state = (s?: AuditState) => s ? { ...(typeof s.limit==='number' && Number.isInteger(s.limit) && s.limit>=0 && s.limit<=100 ? {limit:s.limit} : {}), ...(managementId(s.roleId) ? { roleId: s.roleId } : {}), ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}), ...(Array.isArray(s.permissions) ? { permissions: ALL_ADMIN_PERMISSIONS.filter(p => s.permissions!.includes(p)) } : {}) } : undefined
  const changes = change ? JSON.stringify({ memberId: managementId(change.memberId) ? change.memberId : undefined, fields: change.fields?.filter(f => ['name','roleId','enabled','permissions','credential','limit'].includes(f)), before: state(change.before), after: state(change.after) }) : null
  const publicId = (v: string | null) => managementId(v) ? (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v) || [OWNER_ROLE,VIEWER_ROLE,AUDITOR_ROLE].includes(v) ? v : 'ref:' + digestAdminKey(v).slice(0,24)) : null
  return [nowIso(), actor?.id ?? 'unverified', actor?.name ?? '未验证', actor?.roleId ?? '', op.action, publicId(change?.targetId ?? op.targetId), outcome, reason, /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|req-[0-9a-z]{1,12})$/i.test(op.requestId) ? op.requestId : '', changes]
}
const auditColumns = 'at,actor_id,actor_name,role_id,action,target_id,outcome,reason,request_id,changes'
async function insertAudit(tx: Transaction, actor: AdminActor | null, op: AdminOperation, outcome: 'success'|'denied'|'failed', reason: string|null, change?: AuditChange) {
  await tx.execute({sql:`INSERT INTO admin_audit(${auditColumns}) VALUES(?,?,?,?,?,?,?,?,?,?)`,args:auditValues(actor,op,outcome,reason,change)})
}
export const activeOwnerKeys = `SELECT c.key_hash FROM admin_members m JOIN admin_credentials c ON c.member_id=m.id WHERE m.role_id=? AND m.enabled=1 AND c.revoked_at IS NULL`
const activeOwner = async (tx: Transaction) => (await tx.execute({ sql: activeOwnerKeys+' LIMIT 1', args: [OWNER_ROLE] })).rows.length > 0
export class AdminRbacStore {
  private readonly db: LocalSqliteProcessClient
  private initialization?: Promise<void>
  private readonly recentAnonymous = new Map<string, number>()
  private readonly recentLogins = new Map<string, number>()
  private readonly auditCooldown = new Map<string, number>()
  constructor(readonly filename: string, private readonly migrations: ReadonlyMap<string, readonly string[]> = new Map(), private readonly primary?: Client) {
    // Do not create or follow a management-file symlink; SQLite's journal inherits its private file mode.
    try { fs.closeSync(fs.openSync(filename, 'wx', 0o600)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.lstatSync(filename).isFile()) throw error }
    this.db = new LocalSqliteProcessClient({ url: 'file:' + encodeURIComponent(filename) }, { cacheKb: 1024, mmapBytes: 0 })
  }
  async close(): Promise<void> { const receipt = await this.db.closeWithReceipt(); if (!receipt.healthy) throw new Error('后台数据库未确认关闭') }
  private async transaction<T>(mode: 'read'|'write', fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const tx = await this.db.transaction(mode)
    try { const value = await fn(tx); await tx.commit(); return value }
    catch (error) { if (!tx.closed) await tx.rollback(); throw error }
    finally { tx.close() }
  }
  ready(): Promise<void> {
    return this.initialization ??= this.transaction('write', async tx => {
      await tx.batch(coreSchema); await installBootstrapReceipts(tx); const now = nowIso()
      const basic: AdminPermission[] = ['status.read','metrics.read','rules.read']
      for (const [id, name, list] of [[OWNER_ROLE,'主管理员',ALL_ADMIN_PERMISSIONS],[VIEWER_ROLE,'只读管理员',basic],[AUDITOR_ROLE,'审计管理员',[...basic,'members.read','roles.read','audit.read']]] as const) {
        await tx.execute({ sql: `INSERT INTO admin_roles(id,name,permissions,builtin,created_at,updated_at) VALUES(?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,permissions=excluded.permissions,builtin=1,updated_at=excluded.updated_at WHERE admin_roles.name<>excluded.name OR admin_roles.permissions<>excluded.permissions OR admin_roles.builtin<>1`, args: [id,name,JSON.stringify(list),now,now] })
      }
      for (const [id, statements] of this.migrations) {
        if ((await tx.execute({ sql: 'SELECT 1 FROM admin_schema WHERE id=?', args: [id] })).rows.length) continue
        await tx.batch([...statements]); await tx.execute({ sql: 'INSERT INTO admin_schema(id) VALUES(?)', args: [id] })
      }
    }).catch(err => { this.initialization = undefined; throw err })
  }
  /** There is no unauthenticated recovery actor: an offline bootstrap audits issuance, not probes. */
  async offlineBootstrap<T extends {state:'created'|'existing'|'blocked'}>(work: (tx: Transaction, record: (change: AuditChange) => void) => Promise<T>): Promise<T> {
    await this.ready()
    const actor: AdminActor = {id:'offline-bootstrap', name:'服务器首次初始化', roleId:OWNER_ROLE, roleName:'主管理员', permissions:[], recovery:false, credentialId:null}
    const op = {action:'offline.setup', targetId:null, requestId:randomUUID()}
    try {
      return await this.transaction('write', async tx => {
        let change: AuditChange | undefined
        const result = await work(tx, value => { change=value })
        if (result.state === 'created') await insertAudit(tx,actor,op,'success',null,change)
        if (result.state === 'blocked') await insertAudit(tx,actor,op,'denied','bootstrap_closed')
        return result
      })
    } catch (error) { await this.failed(actor,op,error,true); throw error }
  }
  /** Local maintenance only. No HTTP proof or online route can select this actor. Business-key
   * changes record their audit in the same business transaction; the existing projector delivers it. */
  async offlineReissue<T>(kind: 'admin' | 'default-tenant-admin', work: (tx: Transaction, audit: (target: string, business?: Transaction) => Promise<void>) => Promise<T>): Promise<T> {
    await this.ready()
    const actor: AdminActor = {id:'offline-operator',name:'服务器运维',roleId:OWNER_ROLE,roleName:'主管理员',permissions:[],recovery:false,credentialId:null}
    const op = {action:kind==='admin' ? 'offline.owner.issue' : 'offline.tenant.issue',targetId:null,requestId:randomUUID()}
    try {
      return await this.transaction('write', tx => work(tx, async (targetId,business) => {
        const change: AuditChange = {targetId,fields:['credential']}
        if (business) await business.execute({sql:`INSERT INTO account_admin_audit_outbox(event_id,${auditColumns}) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,args:[randomUUID(),...auditValues(actor,op,'success',null,change)]})
        else await insertAudit(tx,actor,op,'success',null,change)
      }))
    } catch (error) { await this.failed(actor,op,error,true); throw error }
  }
  private async requireFreshDesktop(management: Pick<Transaction,'execute'>, primary: Pick<Transaction,'execute'>) {
    if ((await bootstrapReceipts(management)).size || await hasDefaultTenant(primary)) {
      throw new AdminHttpError(403, '此引擎已初始化。请在浏览器打开管理后台，使用已有管理员凭据登录。', 'bootstrap_closed')
    }
  }
  /** The legacy default-key registration shares the same lock order and one-time seal as the CLI. */
  async registerDefaultTenant<T>(firstOnly: boolean, work: (tx: Transaction) => Promise<T>): Promise<T> {
    await this.ready(); const primary = this.primary
    if (!primary) throw new Error('Missing primary database')
    return this.transaction('write', async management => {
      const tx = await primary.transaction('write')
      try {
        if (firstOnly) await this.requireFreshDesktop(management, tx)
        const result = await work(tx)
        await rememberBootstrap(management, tenantReceipt)
        await tx.commit() // The default tenant row itself also seals bootstrap if the sidecar commit fails.
        return result
      } finally {
        try { if (!tx.closed) await tx.rollback() } finally { tx.close() }
      }
    })
  }
  private async actor(tx: Pick<Transaction,'execute'>, proof: AdminProof): Promise<AdminActor> {
    if (proof.kind === 'desktop') {
      if (!this.primary) throw new Error('Missing primary database')
      await this.requireFreshDesktop(tx, this.primary)
      return desktopActor(proof)
    }
    if (proof.kind === 'recovery') return recoveryActor(proof.id)
    const row = (await tx.execute({ sql: `SELECT c.id AS credential_id,m.id,m.name,m.role_id,r.name AS role_name,r.permissions FROM admin_credentials c JOIN admin_members m ON m.id=c.member_id JOIN admin_roles r ON r.id=m.role_id WHERE c.key_hash=? AND c.revoked_at IS NULL AND m.enabled=1`, args: [proof.digest] })).rows[0]
    if (!row) throw new AdminHttpError(401, '后台密钥无效或已撤销。', 'invalid_credential')
    return { id: String(row.id), name: String(row.name), roleId: String(row.role_id), roleName: String(row.role_name), permissions: readPermissions(row.permissions), recovery: false, credentialId: String(row.credential_id) }
  }
  private async failed(actor: AdminActor | null, op: AdminOperation, error: unknown, mutation: boolean) {
    const now = Date.now(), logical = error instanceof AdminHttpError
    if (!actor) {
      const type = logical ? error.status + ':' + error.reason : 'internal'
      if (now - (this.recentAnonymous.get(type) ?? 0) < 60000) return
      if (this.recentAnonymous.size >= 16) this.recentAnonymous.delete(this.recentAnonymous.keys().next().value!)
      this.recentAnonymous.set(type,now)
    }
    if (!mutation && actor && logical && error.status === 403) {
      const key = actor.id + ':' + op.action, last = this.auditCooldown.get(key) ?? 0
      if (now - last < 1000) return
      if (this.auditCooldown.size >= 1024) this.auditCooldown.delete(this.auditCooldown.keys().next().value!)
      this.auditCooldown.set(key, now)
    }
    const reason = logical && /^[a-z_]{1,50}$/.test(error.reason) ? error.reason : 'operation_failed'
    await this.transaction('write', tx => insertAudit(tx, actor, op, logical && [401,403].includes(error.status) ? 'denied' : 'failed', reason))
  }
  /** Called only for an already-open management service. Never create it just to log unsolicited traffic. */
  async deniedAtGate(op: AdminOperation, reason: string, businessId?: string, mutation = false): Promise<void> {
    const actor: AdminActor | null = businessId ? { id: businessId, name:'无后台权限的业务账号', roleId:'business-account', roleName:'业务账号', permissions:[], recovery:false, credentialId:null } : null
    await this.failed(actor, op, new AdminHttpError(actor ? 403 : 401, '', reason), mutation)
  }
  private checkGrant(actor: AdminActor, permission?: AdminPermission): void {
    if (permission && !actor.permissions.includes(permission)) throw new AdminHttpError(403, '当前后台角色没有此操作权限。', 'permission_denied')
  }
  /** A single joined SELECT is already an atomic snapshot; status/metrics need no BEGIN/COMMIT round trips. */
  async authorize(proof: AdminProof, op: AdminOperation): Promise<AdminMe> {
    await this.ready(); let actor: AdminActor | null = null
    try {
      actor = await this.actor(this.db, proof); this.checkGrant(actor, op.permission)
      return publicActor(actor)
    } catch (error) { await this.failed(actor, op, error, false); throw error }
  }
  async identify(proof: AdminProof, requestId: string): Promise<AdminMe> {
    const key = proof.kind === 'key' ? proof.digest : proof.id, now = Date.now()
    const op = { action:'admin.login', targetId:null, requestId }
    if (now - (this.recentLogins.get(key) ?? 0) < 60000) return this.authorize(proof,op)
    // Reserve only the audit interval; every concurrent caller still authenticates its live credential.
    if (this.recentLogins.size >= 1024) this.recentLogins.delete(this.recentLogins.keys().next().value!)
    this.recentLogins.set(key,now)
    try { return await this.run(proof,op,true,(_tx,actor) => publicActor(actor)) }
    catch(error) { if(this.recentLogins.get(key) === now) this.recentLogins.delete(key); throw error }
  }
  /** A receipt is needed only until its business outbox row is acknowledged. Unlike the audit log,
   * its lifetime is independent of retention, so a long disk failure cannot resurrect an old event. */
  private async flushAccountAudit(primary: Client, through: bigint): Promise<void> {
    const columns = auditColumns.split(',')
    for (;;) {
      const copied = await this.transaction('write', async tx => {
        // All projectors (including another process) take the admin write lock before selecting work.
        // Only receipts from a PREVIOUSLY COMMITTED admin transaction may acknowledge business rows.
        const receipts = (await tx.execute('SELECT event_id FROM admin_account_pending_receipts LIMIT 128')).rows
        if (receipts.length) {
          const ids = receipts.map(row => row.event_id), marks = ids.map(() => '?').join(',')
          await primary.execute({ sql: `DELETE FROM account_admin_audit_outbox WHERE event_id IN (${marks})`, args: ids })
          await tx.execute({ sql: `DELETE FROM admin_account_pending_receipts WHERE event_id IN (${marks})`, args: ids })
        }
        const events = (await primary.execute({
          sql: `SELECT event_id,${auditColumns} FROM account_admin_audit_outbox WHERE seq<=? ORDER BY seq LIMIT 128`,
          args: [through.toString()],
        })).rows
        if (!events.length) return false
        await tx.batch(events.flatMap(event => [
          { sql: `INSERT INTO admin_audit(${auditColumns}) VALUES(?,?,?,?,?,?,?,?,?,?)`, args: columns.map(k => event[k]) },
          { sql: 'INSERT INTO admin_account_pending_receipts(event_id) VALUES(?)', args: [event.event_id] },
        ]))
        return true
      })
      if (!copied) return
    }
  }
  private projection?: { through: bigint; task: Promise<void> }
  async syncAccountAudit(): Promise<void> {
    const primary = this.primary
    if (!primary) return
    const last = (await primary.execute('SELECT CAST(MAX(seq) AS TEXT) AS last FROM account_admin_audit_outbox')).rows[0]?.last
    if (last == null) return
    // An audit reader must cover every committed event visible at entry, even when joining an older
    // flush. New events beyond this fence cannot keep this request running indefinitely.
    const through = BigInt(String(last))
    while (this.projection) {
      const pending = this.projection
      await pending.task
      if (pending.through >= through) return
    }
    const task = this.flushAccountAudit(primary, through).finally(() => { this.projection = undefined })
    this.projection = { through, task }
    return task
  }
  /** Hold the management write lock for authorization and revoke ordering; only the business file is changed.
   * Its audit outbox and the account change commit together, even if the process crashes before projection. */
  async runAccount<T>(proof: AdminProof, op: AdminOperation, write: boolean, work: AdminTask<T>): Promise<T> {
    await this.ready(); const primary=this.primary
    if(!primary||primary.closed) throw new Error('Account database unavailable')
    let actor: AdminActor|null=null, committed=false, result!: T
    try {
      await this.transaction(write?'write':'read',async authTx=>{
        const current=await this.actor(authTx,proof); actor=current; this.checkGrant(current,op.permission)
        const tx=await primary.transaction(write?'write':'read')
        try {
          let change: AuditChange|undefined
          result=await work(tx,current,value=>{change=value})
          if(write) await tx.execute({sql:`INSERT INTO account_admin_audit_outbox(event_id,${auditColumns}) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,args:[randomUUID(),...auditValues(current,op,'success',null,change)]})
          if(proof.kind==='desktop'&&!proof.active()) throw new AdminHttpError(401,'本机管理窗口已关闭。','invalid_credential')
          await tx.commit(); committed=true
        } finally {tx.close()}
      })
    } catch(error) {if(!committed){await this.failed(actor,op,error,write);throw error}}
    // The business write and its audit are already durable. Never cause an accidental duplicate write by reporting a projection failure as failure of the operation.
    if(write) await this.syncAccountAudit().catch(()=>{})
    return result
  }
  async run<T>(proof: AdminProof, op: AdminOperation, write: boolean, work: AdminTask<T>): Promise<T> {
    await this.ready(); let actor: AdminActor | null = null
    try {
      return await this.transaction(write ? 'write' : 'read', async tx => {
        const current = await this.actor(tx, proof); actor = current
        this.checkGrant(current,op.permission)
        const guardOwner = write && ['member.update','member.delete','credential.revoke'].includes(op.action) && await activeOwner(tx)
        let change: AuditChange | undefined
        const value = await work(tx, current, value => { change = value })
        if (guardOwner && !await activeOwner(tx)) throw new AdminHttpError(409, '必须保留至少一位已启用且拥有有效后台密钥的主管理员。', 'last_owner')
        if (proof.kind === 'desktop' && !proof.active()) throw new AdminHttpError(401, '本机管理窗口已关闭。', 'invalid_credential')
        if (write) await insertAudit(tx, current, op, 'success', null, change)
        return value
      })
    } catch (error) { await this.failed(actor, op, error, write); throw error }
  }
}
/** Validate an initialized engine using schema metadata only; do not create the file or migrate it. */
export async function inspectOfflinePrimary(primary: string): Promise<'full' | 'coordination'> {
  const reader = new LocalSqliteProcessClient({url: 'file:' + encodeURIComponent(primary)}, {inspectOnly:true})
  try {
    const columns = async (table: 'users' | 'conversations' | 'sessions' | 'tenant_configs') => new Set((await reader.execute(`PRAGMA table_info(${table})`)).rows.map(row => row.name))
    const users = await columns('users'), conversations = await columns('conversations')
    if (['id','tenant_id','api_key_hash'].every(k => users.has(k)) && ['tenant_id','session_id','role'].every(k => conversations.has(k))) return 'full'
    const sessions = await columns('sessions'), configs = await columns('tenant_configs')
    if (['session_id','tenant_id','agent_id','metadata'].every(k => sessions.has(k)) && ['tenant_id','key','value','updated_at'].every(k => configs.has(k))) return 'coordination'
    throw new Error('请选择已初始化的引擎主数据库。')
  } finally {
    if (!(await reader.closeWithReceipt()).healthy) throw new Error('未确认关闭主数据库读取连接。')
  }
}
