import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest'
import { AdminRbacStore, managementDatabasePath } from '../api/http/admin/rbac-storage.js'
import { backupPair, restorePair } from '../admin-data.js'
import { LocalSqliteProcessClient } from '../storage/sqlite/local-process-client.js'
import { up as initialSchema } from '../storage/sqlite/migrations/001_initial.js'
import { up as addUserName } from '../storage/sqlite/migrations/013_add_user_name.js'

const engine = fileURLToPath(new URL('../../', import.meta.url))
const scratch = path.join(engine, '.e2e-tmp', 'admin-data-tests')
let root: string
const withDb = async <T>(file: string, fn: (db: LocalSqliteProcessClient) => Promise<T>) => {
  const db = new LocalSqliteProcessClient({url:'file:'+encodeURIComponent(file)}, {cacheKb:1024,mmapBytes:0})
  try { return await fn(db) } finally { expect((await db.closeWithReceipt()).healthy).toBe(true) }
}

describe('enterprise database pair backup and restore', () => {
  beforeAll(() => { mkdirSync(scratch,{recursive:true});root=mkdtempSync(path.join(scratch,'run-')) })
  beforeEach(() => { vi.stubEnv('AETHER_GLOBAL_DIR',path.join(root,'global'));vi.stubEnv('HOME',path.join(root,'home'));vi.stubEnv('USERPROFILE',path.join(root,'home')) })
  afterEach(() => { vi.unstubAllEnvs() })
  afterAll(() => { if (!root) return; const actual=realpathSync(root);expect(path.dirname(actual)).toBe(realpathSync(scratch));expect(lstatSync(actual).isSymbolicLink()).toBe(false);rmSync(actual,{recursive:true,force:true}) })

  it('takes an atomic pair snapshot and restores it without touching the source', async () => {
    const primary=path.join(root,'service.db')
    await withDb(primary,async db=>{await initialSchema(db);await addUserName(db);await db.execute({sql:"INSERT INTO users(id,tenant_id,api_key_hash,name) VALUES('u1','default','h1','Default')",args:[]})})
    const store=new AdminRbacStore(managementDatabasePath(primary));try {await store.ready()}finally {await store.close()}
    const side=managementDatabasePath(primary)
    await withDb(side,async db=>{await db.execute({sql:"INSERT INTO admin_members(id,name,role_id,enabled,created_at,updated_at) VALUES('m1','Ops','super-admin',1,'now','now')",args:[]})})
    const beforeMain = await withDb(primary,async db=>String((await db.execute("SELECT name FROM users WHERE id='u1'")).rows[0].name)), beforeSide = await withDb(side,async db=>Number((await db.execute("SELECT count(*) AS n FROM admin_members WHERE id='m1'")).rows[0].n))
    const backup=await backupPair(primary)
    expect(readdirSync(backup).sort()).toEqual(['engine.db','engine.db.admin.sqlite','manifest.json'])
    const manifest=JSON.parse(readFileSync(path.join(backup,'manifest.json'),'utf8'))
    expect(manifest.format).toBe('aether-db-pair/v1')
    const restored=await restorePair(backup,path.join(root,'restored'))
    expect(existsSync(path.join(restored,'engine.db'))).toBe(true)
    expect(await withDb(primary,async db=>String((await db.execute("SELECT name FROM users WHERE id='u1'")).rows[0].name))).toBe(beforeMain);expect(await withDb(side,async db=>Number((await db.execute("SELECT count(*) AS n FROM admin_members WHERE id='m1'")).rows[0].n))).toBe(beforeSide)
    expect(await withDb(path.join(restored,'engine.db'),async db=>String((await db.execute("SELECT name FROM users WHERE id='u1'")).rows[0].name))).toBe('Default')
    expect(await withDb(path.join(restored,'engine.db.admin.sqlite'),async db=>Number((await db.execute("SELECT count(*) AS n FROM admin_members WHERE id='m1'")).rows[0].n))).toBe(1)
  },25_000)

  it('does not publish an incomplete or tampered snapshot', async () => {
    const primary=path.join(root,'tamper.db')
    await withDb(primary,async db=>{await initialSchema(db);await addUserName(db)})
    const store=new AdminRbacStore(managementDatabasePath(primary));try {await store.ready()}finally {await store.close()}
    const backup=await backupPair(primary), manifest=path.join(backup,'manifest.json')
    const text=readFileSync(manifest,'utf8').replace('aether-db-pair/v1','bad-format');writeFileSync(manifest,text)
    await expect(restorePair(backup,path.join(root,'restored-tampered'))).rejects.toThrow('备份清单格式无效')
    expect(existsSync(path.join(root,'restored-tampered'))).toBe(false)
  },25_000)
})
