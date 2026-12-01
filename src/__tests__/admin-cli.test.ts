import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../storage/sqlite/local-process-client.js'
import { up as initialSchema } from '../storage/sqlite/migrations/001_initial.js'
import { up as addUserName } from '../storage/sqlite/migrations/013_add_user_name.js'

const engine = fileURLToPath(new URL('../../', import.meta.url))
const scratch = path.join(engine, '.e2e-tmp', 'service-credentials', 'admin-cli-tests')
const cli = fileURLToPath(new URL('../admin-cli.ts', import.meta.url))
let root: string, cwd: string, managed: string, globalDir: string, shim: string
function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text, { mode: 0o600 })
}
function json(file: string, env: Record<string, string>): void { write(file, JSON.stringify({ env })) }
function command(args: string[], extra: NodeJS.ProcessEnv = {}, terminal = false, input = '') {
  // Only the child sees these aliases; neither its config, home nor sqlite can point at the developer's profile.
  const home = path.join(cwd, 'home'), temp = path.join(root, 'tmp')
  const env: NodeJS.ProcessEnv = { AETHER_GLOBAL_DIR: globalDir, PROGRAMDATA: path.dirname(path.dirname(managed)),
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'),
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: temp, TMPDIR: temp, TEMP: temp, TMP: temp, DATA_DIR: path.join(cwd, 'must-not-open.db'),
    NODE_ENV: 'test', LOG_LEVEL: 'debug', ...extra }
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot; env.WINDIR = process.env.WINDIR; env.ComSpec = process.env.ComSpec; env.PATHEXT = process.env.PATHEXT
    env.PATH = [path.dirname(process.execPath), path.join(process.env.SystemRoot!, 'System32')].join(path.delimiter)
  } else env.PATH = [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter)
  const preload = process.platform === 'win32' ? [] : ['--require', shim]
  if (terminal) {
    const tty = path.join(cwd, 'stdout-tty.cjs')
    write(tty, "for (const s of [process.stdin,process.stdout]) Object.defineProperty(s, 'isTTY', { value: true })")
    preload.push('--require', tty)
  }
  const result = spawnSync(process.execPath, [...preload, '--import', 'tsx', cli, ...args], {
    cwd, env, input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  })
  if (result.error) throw new Error(`CLI did not finish: ${(result.error as NodeJS.ErrnoException).code}`)
  if (!extra.DATA_DIR) expect(existsSync(env.DATA_DIR!)).toBe(false)
  return { code: result.status, out: result.stdout, err: result.stderr }
}
/** Inspect the file's actual OS ACL rather than checking that the CLI ran a permissions command. */
function expectPrivateFile(file: string): void {
  const stat = lstatSync(file)
  expect(stat.isFile() && !stat.isSymbolicLink()).toBe(true)
  if (process.platform !== 'win32') { expect(stat.mode & 0o777).toBe(0o600); return }
  const exe = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const inspect = `
    $ErrorActionPreference = 'Stop'
    $acl = [System.IO.File]::GetAccessControl($env:AETHER_CLI_TEST_ACL_PATH)
    $sidType = [System.Security.Principal.SecurityIdentifier]
    [Console]::WriteLine([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
    [Console]::WriteLine($acl.AreAccessRulesProtected)
    $full = [System.Security.AccessControl.FileSystemRights]::FullControl
    foreach ($rule in $acl.GetAccessRules($true,$true,$sidType)) {
      [Console]::WriteLine(('{0}|{1}|{2}|{3}' -f $rule.IdentityReference.Value,$rule.AccessControlType,$rule.IsInherited,(($rule.FileSystemRights -band $full) -eq $full)))
    }`
  const evidence = spawnSync(exe, ['-NoLogo','-NoProfile','-NonInteractive','-Command',inspect], {
    env:{...process.env,AETHER_CLI_TEST_ACL_PATH:file},encoding:'utf8',windowsHide:true,timeout:10_000,
  })
  const diagnostic = evidence.stderr?.replace(/aether_admin_[A-Za-z0-9_-]{43}/g,'[redacted]').slice(0,900) ?? ''
  expect(evidence.status, 'Windows must confirm the new file ACL: '+diagnostic).toBe(0)
  const [me, protectedAcl, ...rules] = evidence.stdout.trim().split(/\r?\n/)
  expect(me).toMatch(/^S-1-\d+(?:-\d+)+$/)
  expect(protectedAcl).toBe('True')
  expect(rules).toEqual([me+'|Allow|False|True'])
}
const invoke = (action: string, env?: NodeJS.ProcessEnv) => command(['token', action], env)
const clean = (out: string) => ({ code: 0, out: out + '\n', err: '' })

beforeAll(() => { mkdirSync(scratch, { recursive: true }); root = mkdtempSync(path.join(scratch, 'run-')); mkdirSync(path.join(root, 'tmp')) })
beforeEach(() => {
  cwd = mkdtempSync(path.join(root, 'case-'))
  globalDir = path.join(cwd, 'global'); managed = path.join(cwd, 'programdata', 'Aether', 'settings.json')
  mkdirSync(path.join(cwd, 'home'))
  if (process.platform !== 'win32') {
    // Production locates managed settings at a fixed OS path on Unix. Redirect this single file
    // in the isolated child before loading any application module; never inspect system settings.
    const system = process.platform === 'darwin' ? '/Library/Application Support/Aether/settings.json' : '/etc/aether/settings.json'
    shim = path.join(cwd, 'managed-path.cjs')
    write(shim, `const fs = require('node:fs'); for(const method of ['existsSync','readFileSync']) { const read=fs[method]; fs[method]=(p,...rest)=>read(p===${JSON.stringify(system)}?${JSON.stringify(managed)}:p,...rest) }; require('node:module').syncBuiltinESMExports();`)
  }
})
afterAll(() => {
  if (!root || path.dirname(root) !== scratch || !path.basename(root).startsWith('run-') || lstatSync(root).isSymbolicLink() || path.dirname(realpathSync(root)) !== realpathSync(scratch)) throw new Error('Unexpected CLI fixture root')
  rmSync(root, { recursive: true })
})

describe('standalone administrator token commands', () => {
  it('distinguishes an absent setting from an empty one without producing a token', () => {
    expect(invoke('status')).toEqual(clean('not-set'))
    expect(invoke('show')).toMatchObject({ code: 1, out: '' })
    write(path.join(cwd, '.env'), 'AETHER_INSTANCE_TOKEN=""\n')
    expect(invoke('status')).toEqual(clean('empty'))
    expect(invoke('show')).toMatchObject({ code: 1, out: '' })
  }, 15_000)

  it('honors launch and managed instance tokens but never trusts a user or project JSON token', () => {
    const inherited = { AETHER_INSTANCE_TOKEN: 'test-launch' }
    write(path.join(cwd, '.env'), 'AETHER_INSTANCE_TOKEN="test-dotenv"\n')
    expect(invoke('show')).toEqual(clean('test-dotenv'))
    expect(invoke('status', { AETHER_INSTANCE_TOKEN: '' })).toEqual(clean('empty'))
    expect(invoke('show', inherited)).toEqual(clean('test-launch'))
    json(path.join(globalDir, 'aether.json'), { AETHER_INSTANCE_TOKEN: 'test-user' })
    expect(invoke('show', inherited)).toEqual(clean('test-launch'))
    json(path.join(cwd, '.aether', 'aether.json'), { AETHER_INSTANCE_TOKEN: 'test-legacy-project' })
    expect(invoke('show', inherited)).toEqual(clean('test-launch'))
    json(path.join(cwd, '.ae', 'aether.json'), { UNRELATED: 'test' })
    expect(invoke('show', inherited)).toEqual(clean('test-launch'))
    json(path.join(cwd, '.ae', 'aether.json'), { AETHER_INSTANCE_TOKEN: 'test-project' })
    expect(invoke('show', inherited)).toEqual(clean('test-launch'))
    // Untrusted file tokens are also ignored when the service did not supply a launch token.
    expect(invoke('show')).toEqual(clean('test-dotenv'))
    json(managed, { AETHER_INSTANCE_TOKEN: 'test-managed' })
    expect(invoke('status', inherited)).toEqual(clean('configured'))
    expect(invoke('show', inherited)).toEqual(clean('test-managed'))
    json(managed, { AETHER_INSTANCE_TOKEN: '' })
    expect(invoke('status', inherited)).toEqual(clean('empty'))
  }, 25_000)

  it('generates independent 256-bit candidates without reading or changing configuration', () => {
    const badEnv = { AETHER_ENGINE_PROJECT_ENV: 'invalid-embedded-snapshot' }
    const first = invoke('generate', badEnv), second = invoke('generate', badEnv)
    expect(first).toEqual({ code: 0, out: expect.stringMatching(/^[0-9a-f]{64}\n$/), err: '' })
    expect(second).toEqual({ code: 0, out: expect.stringMatching(/^[0-9a-f]{64}\n$/), err: '' })
    expect(first.out !== second.out).toBe(true)
    expect(invoke('status')).toEqual(clean('not-set'))
  }, 12_000)

  it('does not echo parse fragments, embedded tokens, bad arguments or terminal controls', () => {
    const canary = 'private-test-marker'
    write(path.join(cwd, '.ae', 'aether.json'), '!' + canary)
    expect(invoke('status', { AETHER_INSTANCE_TOKEN: canary })).toEqual(clean('configured'))
    const outputs = [invoke('show', { AETHER_DESKTOP_OWNED: '1', AETHER_INSTANCE_TOKEN: canary }),
      invoke('status', { AETHER_ENGINE_PROJECT_ENV: canary }), invoke('show', { AETHER_INSTANCE_TOKEN: canary + '\nmore' }),
      command(['token', 'show', canary])]
    expect(outputs.map(r => r.code)).toEqual([1, 1, 1, 2]); expect(outputs.every(r => !r.out && r.err.length > 0 && !r.err.includes(canary))).toBe(true)
  }, 15_000)
})

async function withDatabase<T>(file: string, operation: (db: LocalSqliteProcessClient) => Promise<T>): Promise<T> {
  const db = new LocalSqliteProcessClient({url:'file:'+encodeURIComponent(file)}, {cacheKb:1024,mmapBytes:0})
  try { return await operation(db) } finally { expect((await db.closeWithReceipt()).healthy).toBe(true) }
}
const hash = (key: string) => createHash('sha256').update(key).digest('hex')
const backup = (kind: string) => path.join(globalDir, 'secrets', kind + '.key')
const readKey = (file: string) => readFileSync(file, 'utf8').trim()
const leaked = (text: string, keys: string[]) => keys.some(key => text.includes(key))
const ownerCount = (primary: string) => withDatabase(primary + '.admin.sqlite', async db => Number((await db.execute('SELECT count(*) AS n FROM admin_members')).rows[0].n))

describe('offline management administrator CLI', () => {
  it('creates a private key file, refuses to overwrite it and never pipes its key', async () => {
    const primary = path.join(cwd,'isolated engine.db'), output = path.join(cwd,'private output','owner key.txt')
    await withDatabase(primary, initialSchema)

    const args = ['admin','create','--data',primary,'--out',output,'--name','CLI 验收管理员']
    write(output,'preexisting sentinel')
    const collision = command(args)
    expect(collision.code).toBe(1); expect(collision.err).toContain('没有覆盖')
    expect(readKey(output)).toBe('preexisting sentinel'); expect(await ownerCount(primary)).toBe(0)
    renameSync(output,path.join(cwd,'preserved.txt'))
    const first = command(args)
    expect(first.code).toBe(0); expect(first.out.length > 0 && first.err.length === 0).toBe(true)
    expectPrivateFile(output)
    const original = readFileSync(output,'utf8'), fileId = lstatSync(output,{bigint:true})
    expect(/^aether_admin_[A-Za-z0-9_-]{43}\n$/.test(original)).toBe(true)
    const retry = command(args), after = lstatSync(output,{bigint:true})
    expect(retry.code).toBe(1); expect(retry.err).toContain('admin recover'); expect(await ownerCount(primary)).toBe(1)
    expect(after.dev === fileId.dev && after.ino === fileId.ino && readFileSync(output,'utf8') === original).toBe(true)
    // Boolean assertions prevent even a failing test from displaying the generated key in the test report.
    expect([first.out,first.err,retry.out,retry.err].every(text => !text.includes(original.trim()) && !/aether_admin_[A-Za-z0-9_-]{43}/.test(text))).toBe(true)
  },25_000)

  it('uses the engine startup database and a private ~/.aether key path when paths are omitted', async () => {
    const primary = path.join(cwd, 'default engine.db')
    await withDatabase(primary, initialSchema)

    const first = command(['admin','create'], { DATA_DIR: primary, AETHER_RUNTIME_PROFILE: 'full' })
    const firstOutput = path.join(globalDir, 'secrets', 'admin.key')
    expect(first.code).toBe(0); expect(first.err).toBe(''); expect(first.out).toContain('密钥文件：')
    expectPrivateFile(firstOutput)
    const second = command(['admin','create'], { DATA_DIR: primary, AETHER_RUNTIME_PROFILE: 'full' })
    expect(second.code).toBe(0); expect(second.err).toBe('')
    const outputs = readdirSync(path.join(globalDir, 'secrets')).filter(file => file.endsWith('.key'))
    expect(outputs).toEqual(['admin.key']); expect(await ownerCount(primary)).toBe(1)
    expect(outputs.every(file => !first.out.includes(readFileSync(path.join(globalDir, 'secrets', file), 'utf8').trim()))).toBe(true)
  },25_000)
})

describe('one-command deployment setup', () => {
  it('uses the running lightweight engine’s store, prints two working credentials in a terminal, then explains the login and tenant onboarding flow', async () => {
    const primary = path.join(cwd, 'active associations.db'), legacy = path.join(cwd, 'unused legacy.db')
    const env = { AETHER_ASSOCIATED_DB:primary, DATA_DIR:legacy, AETHER_RUNTIME_PROFILE:'cli-lite', AETHER_SQLITE_SCHEMA:'coordination-only',
      AETHER_GLOBAL_DIR:globalDir, WORKSPACE_ROOT:cwd, QA_LOG_DIR:path.join(cwd,'qa'), QA_LOG_ENABLED:'false', LOG_LEVEL:'silent',
      AETHER_ENGINE_PORT:'12813', AUTH_ENABLED:'true', AETHER_INSTANCE_TOKEN:randomBytes(24).toString('hex'), ENCRYPTION_KEY:randomBytes(32).toString('hex') }
    for (const [name,value] of Object.entries(env)) vi.stubEnv(name,value)
    const database = await import('../storage/sqlite/db.js')
    const {default: Fastify} = await import('fastify'), app = Fastify()
    try {
      await database.initDb()
      const db = database.getDb(), tables = async () => (await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r => String(r.name))
      expect(await tables()).not.toContain('users')
      const result = command(['admin','setup'], env, true)
      expect(result.code).toBe(0); expect(result.err.length).toBe(0)
      const ownerFile = backup('admin'), tenantFile = backup('default-tenant-admin')
      expectPrivateFile(ownerFile); expectPrivateFile(tenantFile)
      const owner = readKey(ownerFile), tenant = readKey(tenantFile)
      expect(/^aether_admin_[A-Za-z0-9_-]{43}$/.test(owner) && /^[A-Za-z0-9_-]{43}$/.test(tenant) && owner !== tenant).toBe(true)
      const guide = result.out.indexOf('使用说明\n')
      for (const line of ['后台管理员密钥：'+owner, '默认租户 API Key：'+tenant, '密钥文件：'+ownerFile, '密钥文件：'+tenantFile]) {
        const pos = result.out.indexOf(line); expect(pos >= 0 && pos < guide).toBe(true)
      }
      const instructions = result.out.slice(guide)
      for (const text of ['/admin/','12813','管理员密钥','实例令牌','登录已有账号','恢复码','一键创建租户']) expect(instructions.includes(text)).toBe(true)
      expect(leaked(instructions,[owner,tenant,env.AETHER_INSTANCE_TOKEN])).toBe(false)
      const stored = (await db.execute("SELECT api_key_hash FROM users WHERE tenant_id='default'")).rows
      expect(stored.length === 1 && stored[0].api_key_hash === hash(tenant)).toBe(true)
      await withDatabase(primary+'.admin.sqlite', async admin => {
        const credentials = (await admin.execute('SELECT key_hash FROM admin_credentials')).rows
        expect(credentials.length === 1 && credentials[0].key_hash === hash(owner)).toBe(true)
      })
      const {configureRequestAuthentication,authMiddlewareHook} = await import('../api/http/middleware.js')
      const {ADMIN_HEADER} = await import('../auth/admin-key-format.js')
      configureRequestAuthentication(); app.addHook('onRequest',authMiddlewareHook)
      await app.register((await import('../api/http/routes/admin-rbac.js')).adminRbacRoutes)
      await app.register((await import('../api/http/routes/accounts.js')).accountRoutes)
      const { registerFamilyAdminRoutes } = await import('../api/http/admin/account-routes.js')
      registerFamilyAdminRoutes(app)
      const gate = {'x-aether-instance-token':env.AETHER_INSTANCE_TOKEN}, adminHeaders = {...gate,[ADMIN_HEADER]:owner}
      const identity = await app.inject({url:'/admin/me',headers:adminHeaders})
      expect(identity.statusCode).toBe(200); expect(identity.json().data.roleId).toBe('super-admin')
      const login = (recoveryKey: string) => app.inject({method:'POST',url:'/auth/account/login',headers:gate,payload:{recoveryKey}})
      const defaultLogin = await login(tenant)
      expect(defaultLogin.statusCode).toBe(200); expect(defaultLogin.json().data.user.tenantId).toBe('default')
      expect((await login(owner)).statusCode).toBe(401)
      const created = await app.inject({method:'POST',url:'/admin/account-families',headers:adminHeaders,payload:{name:'隔离验收租户'}})
      expect(created.statusCode).toBe(200); const newAccount = created.json().data
      expect(newAccount.limit).toBe(5); const newcomer = await login(newAccount.recoveryKey)
      expect(newcomer.statusCode).toBe(200); expect(newcomer.json().data.user.tenantId === newAccount.tenantId && newAccount.tenantId !== 'default').toBe(true)
      const version = async () => (await db.execute('PRAGMA schema_version')).rows[0].schema_version
      const before = await version(), piped = command(['admin','setup'],env)
      expect(piped.code).toBe(0); expect(leaked(piped.out+piped.err,[owner,tenant])).toBe(false)
      expect(await version()).toBe(before); expect(await ownerCount(primary)).toBe(1)
      expect((await db.execute('SELECT count(*) AS n FROM users')).rows[0].n).toBe(2)
      expect((await tables()).some(t => ['models','conversations','system_config'].includes(t))).toBe(false)
      // Server maintenance, against the same live engine. HTTP sessions never receive an offline issuance capability.
      const otherKey='aether_admin_'+randomBytes(32).toString('base64url')
      await withDatabase(primary+'.admin.sqlite',async side=>{await side.batch([
        "INSERT INTO admin_members VALUES('other-owner','另一位主管理员','super-admin',1,'now','now')",
        {sql:"INSERT INTO admin_credentials VALUES('other-key','other-owner',?,'now',NULL)",args:[hash(otherKey)]}])})
      const me=(key:string)=>app.inject({url:'/admin/me',headers:{...gate,[ADMIN_HEADER]:key}})
      rmSync(ownerFile);rmSync(tenantFile)
      const args=['admin','recover','--member',identity.json().data.id];expect(command(args,env,false,'y\n').code).toBe(1)
      for (const input of ['n\n','\n','']) expect(command(args,env,true,input).code).toBe(1)
      expect([await me(owner),await login(tenant)].map(r=>r.statusCode)).toEqual([200,200]);expect(existsSync(ownerFile)||existsSync(tenantFile)).toBe(false)
      const recovered=command(args,env,true,'y\n');expect(recovered.code).toBe(0)
      const newOwner=readKey(ownerFile),newTenant=readKey(tenantFile);expect(recovered.out.includes(newOwner)&&recovered.out.includes(newTenant)).toBe(true)
      expect((await me(newOwner)).json().data.id).toBe(identity.json().data.id)
      expect((await login(newTenant)).json().data.user.id).toBe(defaultLogin.json().data.user.id)
      expect([await me(owner),await login(tenant),await me(otherKey),await login(newAccount.recoveryKey)].map(r=>r.statusCode)).toEqual([401,401,200,200])
      for (const cmd of [['admin','status'],['admin','list'],['tenant','list'],['admin','show'],['admin','audit']]) {
        const result=command(cmd,env);expect(result.code).toBe(0);expect(leaked(result.out+result.err,[owner,tenant,newOwner,newTenant,otherKey])).toBe(false)
        if (cmd[1]==='audit') expect(result.out.includes('offline.owner.issue') && result.out.includes('offline.tenant.issue')).toBe(true)
      }
      expect(command(args,env,true).out.includes('无需重签')).toBe(true);expect(readKey(ownerFile)===newOwner && readKey(tenantFile)===newTenant).toBe(true)
      expect(existsSync(legacy) || existsSync(legacy+'.admin.sqlite')).toBe(false)
    } finally { try { await app.close(); await database.closeDb() } finally { vi.unstubAllEnvs() } }
  }, 100_000)

  it('reuses older tenant and owner credentials, finds collision-suffixed backups, and never redisplays a revoked or foreign key', async () => {
    const primary = path.join(cwd,'standalone.db'), env = {DATA_DIR:primary, AETHER_RUNTIME_PROFILE:'full'}
    await withDatabase(primary, async db => { await initialSchema(db); await addUserName(db) })
    expect(command(['tenant','init'],env).code).toBe(0)
    const tenant = readKey(backup('default-tenant-admin'))
    const partial = command(['admin','setup'],env,true), ownerPath = backup('admin'), owner=readKey(ownerPath)
    expect(partial.code).toBe(0); expect(partial.out.includes('后台管理员：已创建') && partial.out.includes('默认租户管理员：已存在')).toBe(true)
    expect(partial.out.includes('默认租户 API Key：'+tenant)).toBe(true)
    const alternate = backup('admin-1700000000000-2'); renameSync(ownerPath,alternate)
    const foreign = 'aether_admin_'+randomBytes(32).toString('base64url'); write(ownerPath,foreign+'\n')
    const again = command(['admin','setup'],env,true)
    expect(again.code).toBe(0); expect(again.out.includes('后台管理员密钥：'+owner) && again.out.includes('默认租户 API Key：'+tenant)).toBe(true)
    expect(again.out.includes(foreign)).toBe(false); expect(await ownerCount(primary)).toBe(1)
    const external = path.join(cwd,'custom-owner.txt')
    const existing = command(['admin','create','--name','另一位','--out',external],env)
    expect(existing.code).toBe(0); expect(existsSync(external)).toBe(false)
    await withDatabase(primary+'.admin.sqlite', async db => { await db.execute({sql:'UPDATE admin_credentials SET revoked_at=? WHERE key_hash=?',args:[new Date().toISOString(),hash(owner)]}) })
    renameSync(backup('default-tenant-admin'), path.join(cwd,'custom-tenant.txt'))
    const before = readdirSync(path.dirname(ownerPath)), missing = command(['admin','setup'],env,true)
    expect(missing.code).toBe(1); expect(missing.out.includes('未找到与本实例匹配')).toBe(true)
    expect(missing.err.includes('admin recover') && !missing.out.includes('粘贴')).toBe(true)
    expect(leaked(missing.out+missing.err,[owner,tenant,foreign])).toBe(false)
    expect(readdirSync(path.dirname(ownerPath))).toEqual(before); expect(await ownerCount(primary)).toBe(1)
    expect(readKey(ownerPath) === foreign && readKey(alternate) === owner).toBe(true)
  }, 35_000)

  it('keeps all creation commands non-destructive after both backups are lost, even if every old key is revoked', async () => {
    const primary=path.join(cwd,'sealed.db'), output=path.join(cwd,'replacement.key'), env={DATA_DIR:primary,AETHER_RUNTIME_PROFILE:'full'}
    await withDatabase(primary,async db=>{ await initialSchema(db); await addUserName(db) })
    expect(command(['admin','setup'],env).code).toBe(0)
    const keys=[readKey(backup('admin')),readKey(backup('default-tenant-admin'))]
    for (const k of ['admin','default-tenant-admin']) rmSync(backup(k))
    const state = async () => ({
      members:await withDatabase(primary+'.admin.sqlite',async db=>(await db.execute('SELECT * FROM admin_members ORDER BY id')).rows),
      credentials:await withDatabase(primary+'.admin.sqlite',async db=>(await db.execute('SELECT * FROM admin_credentials ORDER BY id')).rows),
      users:await withDatabase(primary,async db=>(await db.execute('SELECT id,tenant_id,api_key_hash FROM users ORDER BY id')).rows),
    })
    const checkClosed = async () => {
      const before=await state()
      for(const args of [['admin','setup'],['admin','create','--name','新名字','--out',output],['tenant','init','--out',output]]) {
        const r=command(args,env,true)
        expect(r.code).toBe(1); expect(r.err.includes('admin recover')).toBe(true)
        expect(/粘贴|admin create/.test(r.out+r.err)||leaked(r.out+r.err,keys)).toBe(false)
      }
      expect(existsSync(output)).toBe(false); expect(readdirSync(path.dirname(backup('admin')))).toEqual([])
      expect(await state()).toEqual(before)
    }
    await checkClosed()
    await withDatabase(primary+'.admin.sqlite',async db=>{await db.batch(["UPDATE admin_credentials SET revoked_at='revoked'",'UPDATE admin_members SET enabled=0'])})
    await withDatabase(primary,async db=>{await db.execute("UPDATE users SET api_key_hash=NULL WHERE tenant_id='default'")})
    await checkClosed()
  }, 45_000)

  it.each(['owner','tenant'] as const)('cannot claim the other administrator on a partial %s installation with a lost backup',async first => {
    const primary=path.join(cwd,'partial.db'), env={DATA_DIR:primary,AETHER_RUNTIME_PROFILE:'full'}, ownerFirst=first==='owner'
    await withDatabase(primary,async db=>{await initialSchema(db);await addUserName(db)})
    expect(command(ownerFirst?['admin','create']:['tenant','init'],env).code).toBe(0)
    const file=backup(ownerFirst?'admin':'default-tenant-admin'), other=backup(ownerFirst?'default-tenant-admin':'admin'), original=readKey(file)
    const foreign=(ownerFirst?'aether_admin_':'')+randomBytes(32).toString('base64url')
    renameSync(file,path.join(cwd,'nonstandard.key')); write(file,foreign)
    const r=command(['admin','setup'],env,true)
    expect(r.code).toBe(1);expect(r.out.includes('未创建')&&r.err.includes('admin recover')).toBe(true)
    expect(leaked(r.out+r.err,[original,foreign])||existsSync(other)).toBe(false)
    expect(await ownerCount(primary)).toBe(ownerFirst?1:0)
    expect(await withDatabase(primary,async db=>(await db.execute('SELECT id FROM users')).rows.length)).toBe(ownerFirst?0:1)
  }, 20_000)

  it('does not confuse a matching child key on a legacy default row with proof of an administrator',async () => {
    const primary=path.join(cwd,'legacy-child.db'), key=randomBytes(32).toString('base64url')
    await withDatabase(primary,async db=>{await initialSchema(db);await addUserName(db);await db.batch([
      'CREATE TABLE account_children(child_id TEXT PRIMARY KEY)', "INSERT INTO account_children VALUES('child')",
      {sql:"INSERT INTO users(id,tenant_id,api_key_hash) VALUES('child','default',?)",args:[hash(key)]}])})
    write(backup('default-tenant-admin'),key)
    const r=command(['admin','setup','--data',primary],{},true)
    expect(r.code).toBe(1); expect(r.out.includes(key)||r.err.includes(key)).toBe(false)
    expect(await ownerCount(primary)).toBe(0); expect(existsSync(backup('admin'))).toBe(false)
  })

  it('discards a rolled-back owner file but preserves a committed tenant file if the separate audit write fails',async () => {
    const primary=path.join(cwd,'receipt-failure.db'); await withDatabase(primary,async db=>{await initialSchema(db);await addUserName(db)})
    const {AdminRbacStore,managementDatabasePath}=await import('../api/http/admin/rbac-storage.js')
    const store=new AdminRbacStore(managementDatabasePath(primary)); try {await store.ready()} finally {await store.close()}
    await withDatabase(primary+'.admin.sqlite',async db=>{await db.execute("CREATE TRIGGER fail_audit BEFORE INSERT ON admin_audit WHEN NEW.action='offline.setup' BEGIN SELECT RAISE(ABORT,'fixture'); END")})
    const args=['--data',primary]
    expect(command(['admin','create',...args]).code).toBe(1);expect(await ownerCount(primary)).toBe(0);expect(existsSync(backup('admin'))).toBe(false)
    const r=command(['tenant','init',...args]);expect(r.code).toBe(0)
    const key=readKey(backup('default-tenant-admin'));expect(leaked(r.out+r.err,[key])).toBe(false)
    expect(await withDatabase(primary,async db=>(await db.execute("SELECT api_key_hash FROM users WHERE tenant_id='default'")).rows[0]?.api_key_hash===hash(key))).toBe(true)
    await withDatabase(primary+'.admin.sqlite',async db=>{await db.execute('DROP TRIGGER fail_audit')})
    expect(command(['admin','setup',...args]).code).toBe(0);expect(readKey(backup('default-tenant-admin'))===key).toBe(true)
  },20_000)

  it('serializes first issuance so overlapping initializers return the same existing credential',async () => {
    const primary=path.join(cwd,'race.db'); await withDatabase(primary,initialSchema)
    vi.stubEnv('AETHER_GLOBAL_DIR',globalDir)
    try {
      const {bootstrapCredential}=await import('../admin-bootstrap.js')
      const states=await Promise.all([bootstrapCredential(primary,'admin'),bootstrapCredential(primary,'admin')])
      expect(states.map(x=>x.state).sort()).toEqual(['created','existing'])
      const key=readKey(backup('admin'))
      expect(states.every(x=>x.state!=='blocked' && x.file?.key===key)).toBe(true)
      expect(await ownerCount(primary)).toBe(1);expect(readdirSync(path.dirname(backup('admin')))).toEqual(['admin.key'])
    } finally {vi.unstubAllEnvs()}
  },15_000)

  it('keeps the committed owner on a tenant failure and lets the operator rerun exactly the same command', async () => {
    const primary = path.join(cwd,'recover.db'), args = ['admin','setup','--data',primary]
    await withDatabase(primary, async db => {
      await initialSchema(db); await addUserName(db)
      await db.execute("CREATE TRIGGER fixture_failure BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT,'fixture'); END")
    })
    const interrupted = command(args)
    expect(interrupted.code).toBe(1); expect(interrupted.err.includes('后台管理员已就绪') && interrupted.err.includes('再运行同一条命令')).toBe(true)
    expect(interrupted.out.includes('使用说明') && interrupted.out.includes('默认租户尚未就绪')).toBe(true)
    expect(existsSync(backup('default-tenant-admin'))).toBe(false)
    const owner = readKey(backup('admin')); expect(leaked(interrupted.out+interrupted.err,[owner])).toBe(false)
    await withDatabase(primary, async db => { await db.execute('DROP TRIGGER fixture_failure') })
    const resumed = command(args), tenant = readKey(backup('default-tenant-admin'))
    expect(resumed.code).toBe(0); expect(resumed.out.includes('后台管理员：已存在') && resumed.out.includes('默认租户管理员：已创建')).toBe(true)
    expect(leaked(resumed.out+resumed.err,[owner,tenant])).toBe(false)
    expect(readKey(backup('admin')) === owner).toBe(true); expect(await ownerCount(primary)).toBe(1)
    expect(readdirSync(path.dirname(backup('admin'))).sort()).toEqual(['admin.key','default-tenant-admin.key'])
  }, 25_000)
})
