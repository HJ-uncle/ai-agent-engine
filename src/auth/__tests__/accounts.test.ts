/** Real HTTP authentication, SQLite persistence, rotation/replay, tenant isolation and identity binding. */
import { issuedFixtureActivation, fixtureActivationProof } from './activation-fixture.js'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AuthContext } from '../types.js'
import type { AccountLoginResult, AccountUser } from '../accounts.js'

const fixture = path.resolve('.e2e-tmp', 'account-simplify', `accounts-${randomUUID()}`)
let app: FastifyInstance
let accounts: typeof import('../accounts.js')
let database: typeof import('../../storage/sqlite/db.js')
let middleware: typeof import('../../api/http/middleware.js')
const instanceHeaders = { 'x-aether-instance-token': 'test-instance-account-token' }
const headers = (session: AccountLoginResult) => ({ ...instanceHeaders, authorization: `Bearer ${session.accessToken}` })
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

beforeAll(async () => {
  fs.mkdirSync(fixture, { recursive: true })
  vi.stubEnv('DATA_DIR', path.join(fixture, 'accounts.db'))
  vi.stubEnv('AUTH_ENABLED', 'true')
  vi.stubEnv('JWT_SECRET', 'account-boundary-fixture-secret')
  vi.stubEnv('ENCRYPTION_KEY', '3'.repeat(64))
  vi.stubEnv('AETHER_INSTANCE_TOKEN', instanceHeaders['x-aether-instance-token'])
  vi.stubEnv('AETHER_ACCOUNT_PROVIDERS_JSON', '[]')
  database = await import('../../storage/sqlite/db.js')
  await database.initDb()
  accounts = await import('../accounts.js')
  middleware = await import('../../api/http/middleware.js')
  middleware.configureRequestAuthentication()
  app = Fastify()
  app.addHook('onRequest', middleware.authMiddlewareHook)
  const { accountRoutes } = await import('../../api/http/routes/accounts.js')
  await app.register(accountRoutes)
  const { modelsRoutes } = await import('../../api/http/routes/models.js')
  const { securityRoutes } = await import('../../api/http/routes/security.js')
  const { requireRoles } = await import('../guards.js')
  await app.register(modelsRoutes)
  await app.register(securityRoutes, { prefix: '/api/v1' })
  app.put('/global-admin', { preHandler: requireRoles('admin') }, async () => ({ changed: true }))
  app.get('/protected', async (request: FastifyRequest & { authContext?: AuthContext }) => request.authContext)
  await app.ready()
})

afterAll(async () => {
  await app?.close()
  database?.closeDb()
  vi.unstubAllEnvs()
  const expected = path.resolve('.e2e-tmp') + path.sep
  if (!fixture.startsWith(expected)) throw new Error('Unsafe fixture path')
  try { fs.rmSync(fixture, { recursive: true, force: true }) }
  catch (error) { if (!(error instanceof Error) || !('code' in error) || !['EPERM', 'EBUSY'].includes(String(error.code))) throw error }
})

async function register(): Promise<AccountLoginResult> {
  // Use distinct legitimate source addresses to avoid coupling lifecycle tests to the rate-limit test.
  const response = await app.inject({ method: 'POST', url: '/auth/account/register', headers: instanceHeaders, remoteAddress: `192.0.2.${++counter}`, payload: { activationCode: await issuedFixtureActivation() } })
  expect(response.statusCode).toBe(200)
  return response.json().data as AccountLoginResult
}
let counter = 1

describe('account lifecycle with enabled authentication and owned-instance gate', () => {
  it('does not bypass the instance gate or expose protected user information', async () => {
    expect((await app.inject({ method: 'POST', url: '/auth/account/register', payload: {} })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/auth/account/me', headers: instanceHeaders })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/auth/account/register/extra', headers: instanceHeaders, payload: {} })).statusCode).toBe(401)
  })
  it('requires one live single-use activation across direct and external enrollment; never partially creates an account', async () => {
    const { issueActivationCode, revokeActivationCode, listActivationCodes } = await import('../account-activation.js')
    const { beginAccountTransaction } = await import('../account-database.js')
    const count=async () => Number((await database.getDb().execute('SELECT count(*) AS n FROM users')).rows[0].n)
    const initial=await count(), opts={method:'POST' as const,url:'/auth/account/register',headers:instanceHeaders,remoteAddress:'192.0.2.204'}
    expect((await app.inject({...opts,payload:{}})).statusCode).toBe(403)
    const identity={providerId:'registration-proof',subject:randomUUID()}
    await expect(accounts.completeExternalIdentity(identity)).rejects.toThrow('开通码')
    const code=await issuedFixtureActivation()
    const attempts=await Promise.all([app.inject({...opts,payload:{activationCode:code}}), app.inject({...opts,payload:{activationCode:code}})])
    expect(attempts.map(r=>r.statusCode).sort()).toEqual([200,403]); expect(await count()).toBe(initial+1)
    const tx=await beginAccountTransaction()
    let revoked='',expired=''
    try {
      const one=await issueActivationCode(tx,'test-admin'), two=await issueActivationCode(tx,'test-admin'); revoked=one.code; expired=two.code
      await revokeActivationCode(tx,one.id)
      await tx.execute({sql:'UPDATE account_activation_codes SET created_at=?,expires_at=? WHERE id=?',args:[Date.now()-2000,Date.now()-1000,two.id]})
      const listing=await listActivationCodes(tx,{limit:100}); expect(JSON.stringify(listing)).not.toContain('aether_activate_')
      expect(listing.items.find(i=>i.id===one.id)?.status).toBe('revoked'); expect(listing.items.find(i=>i.id===two.id)?.status).toBe('expired')
      expect(listing.items.some(i=>i.status==='used')).toBe(true)
      await tx.commit()
    } finally { tx.close() }
    for(const input of [revoked,expired]) expect((await app.inject({...opts,payload:{activationCode:input}})).statusCode).toBe(403)
    expect(await count()).toBe(initial+1)
  })
  it('keeps a pre-activation personal space intact and grants family access only after recent, one-time enrollment', async () => {
    const db = database.getDb(), id = randomUUID(), tenant = `account_${randomUUID()}`, recovery = randomUUID()
    await db.batch([
      { sql: 'INSERT INTO users(id,tenant_id,name) VALUES(?,?,?)', args: [id, tenant, '保留原资料'] },
      { sql: 'INSERT INTO account_profiles(user_id,recovery_hash,updated_at) VALUES(?,?,?)', args: [id, digest(recovery), Date.now()] },
      { sql: 'INSERT INTO memories(tenant_id,session_id,key,value) VALUES(?,?,?,?)', args: [tenant, 'previous', 'sentinel', 'preserved'] },
    ], 'write')
    const old = await accounts.loginAccount(recovery), auth = headers(old)
    expect(old.user.mainAccountActivated).toBe(false)
    const children = () => app.inject({ method: 'GET', url: '/auth/account/children', headers: auth })
    expect((await children()).statusCode).toBe(403)
    const redeem = (activationCode: string) => app.inject({ method: 'POST', url: '/auth/account/activation', headers: auth, payload: { activationCode } })
    const first = await issuedFixtureActivation(), spare = await issuedFixtureActivation()
    // A logged-in account cannot use public registration to turn its current session into another principal.
    expect((await app.inject({ method: 'POST', url: '/auth/account/register', headers: auth, payload: { activationCode: first } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'POST', url: '/auth/account/register', headers: instanceHeaders, payload: { activationCode: first, parentId: id } })).statusCode).toBe(400)
    await db.execute({ sql: 'UPDATE account_sessions SET authenticated_at=? WHERE id=?', args: [Date.now() - 11 * 60_000, old.user.sessionId!] })
    expect((await redeem(first)).statusCode).toBe(403)
    expect((await app.inject({ method: 'POST', url: '/auth/account/reauth', headers: auth, payload: { recoveryKey: recovery } })).statusCode).toBe(200)
    const registration = process.env.AETHER_ACCOUNT_REGISTRATION
    vi.stubEnv('AETHER_ACCOUNT_REGISTRATION', 'false')
    try { expect((await redeem(first)).statusCode).toBe(403) } finally { vi.stubEnv('AETHER_ACCOUNT_REGISTRATION', registration) }
    const accepted = await redeem(first)
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json().data).toMatchObject({ id, tenantId: tenant, sessionId: old.user.sessionId, name: '保留原资料', mainAccountActivated: true })
    expect((await children()).json().data).toMatchObject({ limit: 5, used: 0, children: [] })
    expect((await redeem(spare)).statusCode).toBe(409)
    expect((await db.execute({ sql: 'SELECT used_at FROM account_activation_codes WHERE code_hash=?', args: [digest(spare)] })).rows[0].used_at).toBeNull()
    expect((await db.execute({ sql: 'SELECT value FROM memories WHERE tenant_id=? AND key=?', args: [tenant, 'sentinel'] })).rows[0].value).toBe('preserved')
  })
  it('creates isolated random users and hashes every persistent credential', async () => {
    const a = await register(), b = await register()
    expect(a.user.id).not.toBe(b.user.id)
    expect(a.user.tenantId).not.toBe(b.user.tenantId)
    expect(a.user.tenantId).not.toBe('default')
    expect(a.user.name).toMatch(/^用户 /)
    expect(a.recoveryKey).toMatch(/^aether_recovery_/)
    const response = await app.inject({ method: 'GET', url: '/protected', headers: headers(a) })
    expect(response.json()).toMatchObject({ userId: a.user.id, tenantId: a.user.tenantId, method: 'session', roles: ['tenant-admin'] })
    const stored = await database.getDb().execute({ sql: 'SELECT s.access_hash, p.recovery_hash, r.token_hash FROM account_sessions s JOIN account_profiles p ON p.user_id=s.user_id JOIN account_refresh_tokens r ON r.session_id=s.id WHERE s.user_id=?', args: [a.user.id] })
    expect(stored.rows[0]).toMatchObject({ access_hash: digest(a.accessToken), recovery_hash: digest(a.recoveryKey!), token_hash: digest(a.refreshToken) })
    const me = await app.inject({ method: 'GET', url: '/auth/account/me', headers: headers(a) })
    expect(me.json().data.id).toBe(a.user.id)
    expect(me.headers['cache-control']).toBe('no-store')
    expect(me.body).not.toContain(a.accessToken)
    expect(me.body).not.toContain(a.recoveryKey)
  })
  it('validates profiles and keeps arbitrary metadata outside authorization', async () => {
    const a = await register()
    const update = await app.inject({ method: 'PATCH', url: '/auth/account/profile', headers: headers(a), payload: { name: '研发用户', bio: 'Hello', userData: { department: '研发', roles: ['admin'], custom: { tags: ['test'] } } } })
    expect(update.statusCode).toBe(200)
    expect(update.json().data).toMatchObject({ name: '研发用户', bio: 'Hello', userData: { department: '研发', roles: ['admin'] } })
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(a) })).json().roles).toEqual(['tenant-admin'])
    for (const payload of [{ tenantId: 'default' }, { name: 'x'.repeat(101) }, { avatarUrl: 'javascript:alert(1)' }, { userData: { data: 'x'.repeat(17000) } }]) {
      expect((await app.inject({ method: 'PATCH', url: '/auth/account/profile', headers: headers(a), payload })).statusCode).toBe(400)
    }
  })
  it('restores exactly the original account through its recovery credential', async () => {
    const a = await register()
    const response = await app.inject({ method: 'POST', url: '/auth/account/login', headers: instanceHeaders, payload: { recoveryKey: a.recoveryKey } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.user).toMatchObject({ id: a.user.id, tenantId: a.user.tenantId })
    expect(response.json().data.recoveryKey).toBeUndefined()
    expect((await app.inject({ method: 'POST', url: '/auth/account/login', headers: instanceHeaders, payload: { recoveryKey: 'wrong' } })).statusCode).toBe(401)
  })
  it('rotates refresh tokens atomically and revokes the whole session on replay', async () => {
    const a = await register()
    const refresh = await app.inject({ method: 'POST', url: '/auth/account/refresh', headers: instanceHeaders, payload: { refreshToken: a.refreshToken } })
    expect(refresh.statusCode).toBe(200)
    const b = refresh.json().data as AccountLoginResult
    expect(b.user.id).toBe(a.user.id)
    expect(b.refreshToken).not.toBe(a.refreshToken)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(a) })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(b) })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/auth/account/refresh', headers: instanceHeaders, payload: { refreshToken: a.refreshToken } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(b) })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/auth/account/refresh', headers: instanceHeaders, payload: { refreshToken: b.refreshToken } })).statusCode).toBe(401)
  })
  it('enforces access expiry while allowing a valid refresh and rejects expired session families', async () => {
    const a = await register()
    await database.getDb().execute({ sql: 'UPDATE account_sessions SET access_expires_at=? WHERE id=?', args: [Date.now() - 1, a.user.sessionId!] })
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(a) })).statusCode).toBe(401)
    const b = await accounts.refreshAccountSession(a.refreshToken)
    await database.getDb().execute({ sql: 'UPDATE account_sessions SET expires_at=? WHERE id=?', args: [Date.now() - 1, b.user.sessionId!] })
    await expect(accounts.refreshAccountSession(b.refreshToken)).rejects.toThrow('登录已失效')
  })
  it('lists only owned sessions and prevents revoking another user session', async () => {
    const a = await register(), b = await register()
    const list = await app.inject({ method: 'GET', url: '/auth/account/sessions', headers: headers(a) })
    expect(list.json().data).toHaveLength(1)
    expect(list.json().data[0]).toMatchObject({ id: a.user.sessionId, current: true })
    await app.inject({ method: 'DELETE', url: `/auth/account/sessions/${b.user.sessionId}`, headers: headers(a) })
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(b) })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/auth/account/logout', headers: headers(a), payload: {} })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(a) })).statusCode).toBe(401)
    await expect(accounts.refreshAccountSession(a.refreshToken)).rejects.toThrow('登录已失效')
  })
  it('recovery rotation invalidates old recovery credentials and other sessions', async () => {
    const a = await register(), b = await accounts.loginAccount(a.recoveryKey!)
    const rotated = await app.inject({ method: 'POST', url: '/auth/account/recovery', headers: headers(a), payload: {} })
    expect(rotated.statusCode).toBe(200)
    await expect(accounts.loginAccount(a.recoveryKey!)).rejects.toThrow('恢复凭证无效')
    expect((await accounts.loginAccount(rotated.json().data.recoveryKey)).user.id).toBe(a.user.id)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(b) })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(a) })).statusCode).toBe(200)
    await database.getDb().execute({ sql: 'UPDATE account_sessions SET authenticated_at=? WHERE id=?', args: [Date.now() - 11 * 60_000, a.user.sessionId!] })
    expect((await app.inject({ method: 'POST', url: '/auth/account/recovery', headers: headers(a), payload: {} })).statusCode).toBe(403)
  })
  it('preserves legacy API-key user IDs and tenant data on login', async () => {
    const id = randomUUID(), key = randomUUID(), tenant = `legacy-${randomUUID()}`
    await database.getDb().execute({ sql: 'INSERT INTO users(id,tenant_id,api_key_hash,name) VALUES(?,?,?,?)', args: [id, tenant, digest(key), 'Legacy'] })
    await database.getDb().execute({ sql: 'INSERT INTO memories(tenant_id,session_id,key,value) VALUES(?,?,?,?)', args: [tenant, 'history', 'sentinel', 'existing data'] })
    const result = await accounts.loginAccount(key)
    expect(result.user).toMatchObject({ id, tenantId: tenant })
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(result) })).json().roles).toEqual(['admin'])
    expect((await database.getDb().execute({ sql: 'SELECT value FROM memories WHERE tenant_id=?', args: [tenant] })).rows[0].value).toBe('existing data')
  })
  it('verifies explicit login tokens in local auth-disabled mode instead of losing the account', async () => {
    const a = await register()
    vi.stubEnv('AUTH_ENABLED', 'false'); middleware.configureRequestAuthentication()
    try {
      expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(a) })).json().userId).toBe(a.user.id)
      expect((await app.inject({ method: 'GET', url: '/protected', headers: instanceHeaders })).json()).toMatchObject({ tenantId: 'default', method: 'none' })
      expect((await app.inject({ method: 'GET', url: '/protected', headers: { ...instanceHeaders, authorization: 'Bearer aether_session_invalid' } })).statusCode).toBe(401)
      expect((await app.inject({ method: 'GET', url: '/auth/account/me', headers: instanceHeaders })).statusCode).toBe(401)
    } finally { vi.stubEnv('AUTH_ENABLED', 'true'); middleware.configureRequestAuthentication() }
  })
})

describe('reauthenticating the current account session', () => {
  it('refreshes only the same session authentication time without replacing credentials or extending its lifetime', async () => {
    const account = await register(), otherSession = await accounts.loginAccount(account.recoveryKey!)
    const otherUser = await register(), old = Date.now() - 11 * 60_000
    const db = database.getDb()
    await db.execute({ sql: 'UPDATE account_sessions SET authenticated_at=? WHERE user_id=?', args: [old, account.user.id] })
    const before = (await db.execute({ sql: 'SELECT * FROM account_sessions WHERE id=?', args: [account.user.sessionId!] })).rows[0]
    const wrong = await app.inject({ method: 'POST', url: '/auth/account/reauth', headers: headers(account), payload: { recoveryKey: otherUser.recoveryKey } })
    expect(wrong.statusCode).toBe(403)
    expect((await accounts.getAccountUser(account.user.id, account.user.sessionId)).authenticatedAt).toBe(new Date(old).toISOString())
    const response = await app.inject({ method: 'POST', url: '/auth/account/reauth', headers: headers(account), payload: { recoveryKey: account.recoveryKey } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({ id: account.user.id, tenantId: account.user.tenantId, sessionId: account.user.sessionId, roles: ['tenant-admin'] })
    expect(response.json().data.accessToken).toBeUndefined()
    const after = (await db.execute({ sql: 'SELECT * FROM account_sessions WHERE id=?', args: [account.user.sessionId!] })).rows[0]
    expect(Number(after.authenticated_at)).toBeGreaterThan(old)
    expect(response.json().data.authenticatedAt).toBe(new Date(Number(after.authenticated_at)).toISOString())
    expect({ ...after, authenticated_at: old, last_seen_at: before.last_seen_at }).toEqual({ ...before, authenticated_at: old })
    expect((await accounts.getAccountUser(account.user.id, otherSession.user.sessionId)).authenticatedAt).toBe(new Date(old).toISOString())
    expect((await accounts.authenticateAccountSession(account.accessToken)).userId).toBe(account.user.id)
    expect((await db.execute({ sql: 'SELECT id FROM account_sessions WHERE user_id=?', args: [account.user.id] })).rows).toHaveLength(2)
    expect((await app.inject({ method: 'POST', url: '/auth/account/recovery', headers: headers(account), payload: {} })).statusCode).toBe(200)
  })

  it('requires a live account session and never reactivates a revoked session', async () => {
    const account = await register(), auth = await accounts.authenticateAccountSession(account.accessToken)
    const request = { method: 'POST' as const, url: '/auth/account/reauth', payload: { recoveryKey: account.recoveryKey } }
    expect((await app.inject({ ...request, headers: instanceHeaders })).statusCode).toBe(401)
    await accounts.revokeAccountSession(auth, auth.sessionId)
    expect((await app.inject({ ...request, headers: headers(account) })).statusCode).toBe(401)
    await expect(accounts.reauthenticateAccount(auth, account.recoveryKey!)).rejects.toThrow('登录已失效')
  })

  it('returns trusted stored roles and refuses profile privilege writes', async () => {
    const account = await register()
    const response = await app.inject({ method: 'PATCH', url: '/auth/account/profile', headers: headers(account), payload: { roles: ['admin'] } })
    expect(response.statusCode).toBe(400)
    const updated = await app.inject({ method: 'PATCH', url: '/auth/account/profile', headers: headers(account), payload: { userData: { roles: ['admin'], authenticatedAt: '2099-01-01' } } })
    expect(updated.json().data.roles).toEqual(['tenant-admin'])
    expect(updated.json().data.authenticatedAt).toBe(account.user.authenticatedAt)
    const withoutSession = await accounts.getAccountUser(account.user.id)
    expect(withoutSession.authenticatedAt).toBeUndefined()
    expect(withoutSession.roles).toEqual(['tenant-admin'])
  })

  it('rate-limits current-session verification attempts', async () => {
    const account = await register()
    const request = { method: 'POST' as const, url: '/auth/account/reauth', headers: headers(account), remoteAddress: '192.0.2.231', payload: { recoveryKey: 'wrong' } }
    for (let index = 0; index < 10; index++) expect((await app.inject(request)).statusCode).toBe(403)
    expect((await app.inject(request)).statusCode).toBe(429)
    expect((await accounts.authenticateAccountSession(account.accessToken)).userId).toBe(account.user.id)
  })
})

describe('verified third-party identity mapping', () => {
  it('automatically creates once, keeps metadata, and never merges by email', async () => {
    const identity = { providerId: 'enterprise', issuer: 'https://issuer.example', subject: randomUUID(), email: 'same@example.com', name: 'Third Party', userData: { department: 'R&D', employeeCode: '123' } }
    const a = await accounts.completeExternalIdentity(identity, undefined, await fixtureActivationProof()) as AccountLoginResult
    const b = await accounts.completeExternalIdentity(identity) as AccountLoginResult
    expect(a.user.id).toBe(b.user.id)
    expect(b.user.identities[0].userData).toEqual(identity.userData)
    const c = await accounts.completeExternalIdentity({ ...identity, subject: randomUUID() }, undefined, await fixtureActivationProof()) as AccountLoginResult
    expect(c.user.id).not.toBe(a.user.id)
    const d = await accounts.completeExternalIdentity({ ...identity, issuer: 'https://different.example' }, undefined, await fixtureActivationProof()) as AccountLoginResult
    expect(d.user.id).not.toBe(a.user.id)
  })
  it('binds to the current account without changing user/tenant and rejects takeover', async () => {
    const a = await register(), b = await register()
    const authA = await accounts.authenticateAccountSession(a.accessToken), authB = await accounts.authenticateAccountSession(b.accessToken)
    const identity = { providerId: 'binding-provider', subject: randomUUID(), userData: { name: 'custom', roles: ['admin'] } }
    const linked = await accounts.completeExternalIdentity(identity, authA) as AccountUser
    expect(linked).toMatchObject({ id: a.user.id, tenantId: a.user.tenantId, name: a.user.name })
    expect((await accounts.completeExternalIdentity(identity) as AccountLoginResult).user.id).toBe(a.user.id)
    await expect(accounts.completeExternalIdentity(identity, authB)).rejects.toThrow('已绑定其他账号')
    const old = { ...authA, authenticatedAt: Date.now() - 11 * 60_000 }
    await expect(accounts.completeExternalIdentity({ ...identity, subject: randomUUID() }, old)).rejects.toThrow('重新验证登录')
    await accounts.revokeAccountSession(authA, authA.sessionId)
    await expect(accounts.completeExternalIdentity({ ...identity, subject: randomUUID() }, authA)).rejects.toThrow('登录已失效')
  })
  it('serializes concurrent first login into exactly one internal user', async () => {
    const identity = { providerId: 'concurrent', subject: randomUUID() }
    const grant = await fixtureActivationProof()
    const results = await Promise.all(Array.from({ length: 8 }, () => accounts.completeExternalIdentity(identity, undefined, grant) as Promise<AccountLoginResult>))
    expect(new Set(results.map(result => result.user.id)).size).toBe(1)
    const rows = await database.getDb().execute({ sql: 'SELECT user_id FROM account_identities WHERE provider_id=? AND subject=?', args: [identity.providerId, identity.subject] })
    expect(rows.rows).toHaveLength(1)
  })
  it('prevents unlinking the last usable login route without recovery', async () => {
    const identity = { providerId: 'unlink', subject: randomUUID() }
    const result = await accounts.completeExternalIdentity(identity, undefined, await fixtureActivationProof()) as AccountLoginResult
    const auth = await accounts.authenticateAccountSession(result.accessToken)
    await database.getDb().execute({ sql: 'UPDATE account_profiles SET recovery_hash=NULL WHERE user_id=?', args: [auth.userId!] })
    await expect(accounts.unlinkAccountIdentity(auth, identity.providerId)).rejects.toThrow('先配置恢复凭证')
    await accounts.rotateAccountRecovery(auth)
    expect((await accounts.unlinkAccountIdentity(auth, identity.providerId)).identities).toHaveLength(0)
  })
  it('throttles repeated attempts and supports disabling public registration', async () => {
    for (let attempt = 0; attempt < 10; attempt++) await accounts.checkAccountRateLimit('rate-limit-fixture', 'register')
    await expect(accounts.checkAccountRateLimit('rate-limit-fixture', 'register')).rejects.toThrow('操作过于频繁')
    vi.stubEnv('AETHER_ACCOUNT_REGISTRATION', 'false')
    try { await expect(accounts.registerAccount()).rejects.toThrow('关闭一键创建') }
    finally { vi.stubEnv('AETHER_ACCOUNT_REGISTRATION', 'true') }
  })
})

describe('durable idempotent refresh recovery', () => {
  it('returns the same encrypted retry result after response loss and database reopening', async () => {
    const account = await register(), requestId = randomUUID()
    const first = await accounts.refreshAccountSession(account.refreshToken, requestId)
    const stored = await database.getDb().execute({ sql: 'SELECT request_hash,retry_result,retry_expires_at FROM account_refresh_tokens WHERE token_hash=?', args: [digest(account.refreshToken)] })
    expect(stored.rows[0].request_hash).toBe(digest(requestId))
    expect(String(stored.rows[0].retry_result)).not.toContain(first.accessToken)
    expect(String(stored.rows[0].retry_result)).not.toContain(first.refreshToken)
    database.closeDb()
    const second = await accounts.refreshAccountSession(account.refreshToken, requestId)
    expect(second).toEqual(first)
    expect((await accounts.authenticateAccountSession(second.accessToken)).userId).toBe(account.user.id)
  })
  it('serializes simultaneous retries of the same refresh request into one token generation', async () => {
    const account = await register(), requestId = randomUUID()
    const results = await Promise.all(Array.from({ length: 8 }, () => accounts.refreshAccountSession(account.refreshToken, requestId)))
    expect(new Set(results.map(result => result.accessToken)).size).toBe(1)
    expect(new Set(results.map(result => result.refreshToken)).size).toBe(1)
    const stored = await database.getDb().execute({ sql: 'SELECT COUNT(*) AS count FROM account_refresh_tokens WHERE session_id=?', args: [account.user.sessionId!] })
    expect(Number(stored.rows[0].count)).toBe(2)
  })
  it('rejects a consumed refresh token paired with a different request ID and revokes the session', async () => {
    const account = await register(), first = await accounts.refreshAccountSession(account.refreshToken, randomUUID())
    await expect(accounts.refreshAccountSession(account.refreshToken, randomUUID())).rejects.toThrow('会话已撤销')
    await expect(accounts.authenticateAccountSession(first.accessToken)).rejects.toThrow('登录已失效')
  })
  it('limits idempotent retry time and never resurrects a revoked session', async () => {
    const account = await register(), requestId = randomUUID()
    const first = await accounts.refreshAccountSession(account.refreshToken, requestId)
    const auth = await accounts.authenticateAccountSession(first.accessToken)
    await accounts.revokeAccountSession(auth, auth.sessionId)
    await expect(accounts.refreshAccountSession(account.refreshToken, requestId)).rejects.toThrow('登录已失效')
    const other = await register(), otherRequest = randomUUID()
    await accounts.refreshAccountSession(other.refreshToken, otherRequest)
    await database.getDb().execute({ sql: 'UPDATE account_refresh_tokens SET retry_expires_at=? WHERE token_hash=?', args: [Date.now() - 1, digest(other.refreshToken)] })
    await expect(accounts.refreshAccountSession(other.refreshToken, otherRequest)).rejects.toThrow('会话已撤销')
  })
  it('supports requestId on the real HTTP contract and validates malformed identifiers', async () => {
    const account = await register(), requestId = randomUUID()
    const payload = { refreshToken: account.refreshToken, requestId }
    const first = await app.inject({ method: 'POST', url: '/auth/account/refresh', headers: instanceHeaders, payload })
    const retry = await app.inject({ method: 'POST', url: '/auth/account/refresh', headers: instanceHeaders, payload })
    expect(first.statusCode).toBe(200)
    expect(retry.json().data).toEqual(first.json().data)
    expect((await app.inject({ method: 'POST', url: '/auth/account/refresh', headers: instanceHeaders, payload: { ...payload, requestId: 123 } })).statusCode).toBe(400)
  })
})

describe('account and tenant administrator boundaries', () => {
  it('rejects legacy JWT identity confusion on account endpoints while preserving legacy business auth', async () => {
    const account = await register()
    const { SignJWT } = await import('jose')
    const token = await new SignJWT({ tenantId: 'wrong-tenant', roles: ['admin'] })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(account.user.id)
      .sign(new TextEncoder().encode(process.env.JWT_SECRET!))
    const jwtHeaders = { ...instanceHeaders, authorization: `Bearer ${token}` }
    expect((await app.inject({ method: 'GET', url: '/protected', headers: jwtHeaders })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/auth/account/me', headers: jwtHeaders })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PATCH', url: '/auth/account/profile', headers: jwtHeaders, payload: { name: 'takeover' } })).statusCode).toBe(401)
    expect((await accounts.getAccountUser(account.user.id)).name).toBe(account.user.name)
  })
  it('allows own models but cannot read, update, or delete another tenant models', async () => {
    const a = await register(), b = await register()
    const model = await app.inject({ method: 'POST', url: '/api/v1/models', headers: headers(a), payload: { provider: 'openai', modelId: 'account-fixture', apiKey: 'fixture-model-key-12345', baseUrl: 'https://models.example.com/v1', displayName: 'Original' } })
    expect(model.statusCode).toBe(200)
    const id = model.json().data.id as string
    const other = await app.inject({ method: 'GET', url: '/api/v1/models', headers: headers(b) })
    expect(other.json().data).toEqual([])
    expect((await app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, headers: headers(b), payload: { displayName: 'Stolen' } })).statusCode).toBe(404)
    await app.inject({ method: 'DELETE', url: `/api/v1/models/${id}`, headers: headers(b) })
    const stored = await database.getDb().execute({ sql: 'SELECT display_name, deleted_at FROM models WHERE id=?', args: [id] })
    expect(stored.rows[0]).toMatchObject({ display_name: 'Original', deleted_at: null })
    expect((await app.inject({ method: 'POST', url: `/api/v1/models/${id}/test`, headers: headers(b), payload: {} })).statusCode).toBe(404)
  })
  it.each(['http://127.0.0.1:12323', 'http://169.254.169.254', 'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://10.0.0.1', 'http://2130706433', 'http://0.0.0.0'])('allows local and private model endpoints %s', async baseUrl => {
    const account = await register()
    const response = await app.inject({ method: 'POST', url: '/api/v1/models', headers: headers(account), payload: { provider: 'openai', modelId: `local-${counter}`, apiKey: 'fixture-model-key-12345', baseUrl } })
    expect(response.statusCode).toBe(200)
  })
  it.each(['file:///etc/passwd', 'http://user:pass@models.example.com'])('rejects malformed or credential-bearing temporary model probe endpoint %s before making a network call', async baseUrl => {
    const account = await register()
    const response = await app.inject({ method: 'POST', url: '/api/v1/models/new/test', headers: headers(account), payload: { provider: 'openai', modelId: 'test', apiKey: 'fixture-only', baseUrl } })
    expect(response.statusCode).toBe(400)
    expect(response.json().message).toContain('Invalid base URL')
  })
  it('keeps security modes tenant scoped and denies full-access and instance admin mutations', async () => {
    const a = await register(), b = await register(), sessionId = randomUUID()
    const setMode = await app.inject({ method: 'PUT', url: '/api/v1/security/mode', headers: headers(a), payload: { sessionId, mode: 'safe' } })
    expect(setMode.json().data).toMatchObject({ sessionId, mode: 'safe' })
    const otherMode = await app.inject({ method: 'GET', url: `/api/v1/security/mode?sessionId=${sessionId}`, headers: headers(b) })
    expect(otherMode.json().data.mode).toBe('standard')
    expect((await app.inject({ method: 'PUT', url: '/api/v1/security/mode', headers: headers(a), payload: { sessionId, mode: 'full-access' } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'PUT', url: '/global-admin', headers: headers(a), payload: {} })).json().code).toBe(41015)
  })
})


describe('access rotation without invalidating in-flight requests', () => {
  it('keeps a prior access token only until its original expiry and prunes expired history on refresh', async () => {
    const first = await register()
    const originalExpiry = new Date(first.expiresAt).getTime()
    const second = await accounts.refreshAccountSession(first.refreshToken)
    const stored = await database.getDb().execute({ sql: 'SELECT token_hash,session_id,expires_at FROM account_access_tokens WHERE token_hash=?', args: [digest(first.accessToken)] })
    expect(stored.rows[0]).toMatchObject({ token_hash: digest(first.accessToken), session_id: first.user.sessionId, expires_at: originalExpiry })
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(first) })).statusCode).toBe(200)
    await database.getDb().execute({ sql: 'UPDATE account_access_tokens SET expires_at=? WHERE token_hash=?', args: [Date.now() - 1, digest(first.accessToken)] })
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(first) })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(second) })).statusCode).toBe(200)
    await accounts.refreshAccountSession(second.refreshToken)
    expect((await database.getDb().execute({ sql: 'SELECT token_hash FROM account_access_tokens WHERE token_hash=?', args: [digest(first.accessToken)] })).rows).toHaveLength(0)
  })
  it('retains every still-valid generation across rapid rotations and revokes all on logout', async () => {
    const first = await register(), second = await accounts.refreshAccountSession(first.refreshToken)
    const third = await accounts.refreshAccountSession(second.refreshToken)
    for (const session of [first, second, third]) {
      expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(session) })).statusCode).toBe(200)
    }
    expect((await app.inject({ method: 'POST', url: '/auth/account/logout', headers: headers(first), payload: {} })).statusCode).toBe(200)
    for (const session of [first, second, third]) {
      expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(session) })).statusCode).toBe(401)
    }
  })
  it('never resurrects expired access credentials when a refresh succeeds', async () => {
    const first = await register()
    await database.getDb().execute({ sql: 'UPDATE account_sessions SET access_expires_at=? WHERE id=?', args: [Date.now() - 1, first.user.sessionId!] })
    const second = await accounts.refreshAccountSession(first.refreshToken)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(first) })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/protected', headers: headers(second) })).statusCode).toBe(200)
    expect((await database.getDb().execute({ sql: 'SELECT token_hash FROM account_access_tokens WHERE session_id=?', args: [first.user.sessionId!] })).rows).toHaveLength(0)
  })
  it('rejects every access generation after session expiry or refresh replay', async () => {
    const first = await register(), second = await accounts.refreshAccountSession(first.refreshToken)
    await database.getDb().execute({ sql: 'UPDATE account_sessions SET expires_at=? WHERE id=?', args: [Date.now() - 1, first.user.sessionId!] })
    for (const session of [first, second]) await expect(accounts.authenticateAccountSession(session.accessToken)).rejects.toThrow('登录已失效')
    const another = await register(), rotated = await accounts.refreshAccountSession(another.refreshToken)
    await expect(accounts.refreshAccountSession(another.refreshToken)).rejects.toThrow('会话已撤销')
    for (const session of [another, rotated]) await expect(accounts.authenticateAccountSession(session.accessToken)).rejects.toThrow('登录已失效')
  })
})

describe('optional profile names and separate provider metadata', () => {
  it('keeps an omitted name and generates a random name for explicit blank input', async () => {
    const account = await register()
    const update = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: '/auth/account/profile', headers: headers(account), payload })
    expect((await update({ name: 'Chosen Name' })).json().data.name).toBe('Chosen Name')
    expect((await update({ bio: 'Only update bio' })).json().data.name).toBe('Chosen Name')
    for (const name of ['', '   ', null]) {
      const response = await update({ name })
      expect(response.statusCode).toBe(200)
      expect(response.json().data.name).toMatch(/^用户 [a-f0-9]{6}$/)
    }
  })
  it('persists provider profile fields separately without replacing local profile or colliding with userData keys', async () => {
    const account = await register(), auth = await accounts.authenticateAccountSession(account.accessToken)
    await accounts.updateAccountProfile(auth, { name: 'Local Name', email: 'local@example.com', userData: { local: true } })
    const identity = { providerId: 'profile-fields', subject: randomUUID(), name: 'Provider Name', email: 'provider@example.com', avatarUrl: 'https://profiles.example.com/avatar.png', userData: { name: 'Custom Name', email: 'Custom Email', department: 'Engineering' } }
    const linked = await accounts.completeExternalIdentity(identity, auth) as AccountUser
    expect(linked).toMatchObject({ id: account.user.id, tenantId: account.user.tenantId, name: 'Local Name', email: 'local@example.com', userData: { local: true } })
    expect(linked.identities[0]).toMatchObject(identity)
    const repeated = await accounts.completeExternalIdentity({ providerId: identity.providerId, subject: identity.subject }) as AccountLoginResult
    expect(repeated.user.identities[0]).toMatchObject(identity)
    const updated = await accounts.completeExternalIdentity({ ...identity, name: 'Updated Provider', email: 'updated@example.com', avatarUrl: '', userData: { external: true } }) as AccountLoginResult
    expect(updated.user).toMatchObject({ id: account.user.id, name: 'Local Name', email: 'local@example.com', userData: { local: true } })
    expect(updated.user.identities[0]).toMatchObject({ name: 'Updated Provider', email: 'updated@example.com', avatarUrl: null, userData: { external: true } })
    database.closeDb()
    expect((await accounts.getAccountUser(account.user.id)).identities[0]).toEqual(updated.user.identities[0])
  })
  it('validates provider profile fields for an existing binding before updating any saved identity', async () => {
    const identity = { providerId: 'validate-profile-fields', subject: randomUUID(), name: 'Original' }
    const account = await accounts.completeExternalIdentity(identity, undefined, await fixtureActivationProof()) as AccountLoginResult
    for (const bad of [{ name: 'x'.repeat(101) }, { email: 'x'.repeat(321) }, { avatarUrl: 'javascript:alert(1)' }]) {
      await expect(accounts.completeExternalIdentity({ ...identity, ...bad })).rejects.toThrow()
    }
    expect((await accounts.getAccountUser(account.user.id)).identities[0].name).toBe('Original')
  })
})

describe('existing account database migration', () => {
  it('adds identity fields and access history idempotently without changing saved user mappings', async () => {
    const { createClient } = await import('@libsql/client')
    const db = createClient({ url: ':memory:' })
    try {
      await db.execute('CREATE TABLE account_identities (id TEXT PRIMARY KEY, user_id TEXT, provider_id TEXT, issuer TEXT, subject TEXT, user_data TEXT)')
      await db.execute({ sql: 'INSERT INTO account_identities VALUES(?,?,?,?,?,?)', args: ['identity', 'original-user', 'original-provider', 'original-issuer', 'original-subject', '{"custom":true}'] })
      const accessMigration = await import('../../storage/sqlite/migrations/023_account_access_tokens.js')
      const profileMigration = await import('../../storage/sqlite/migrations/024_account_identity_profiles.js')
      await accessMigration.up(db); await accessMigration.up(db)
      await profileMigration.up(db); await profileMigration.up(db)
      expect((await db.execute('SELECT * FROM account_identities')).rows).toEqual([{ id: 'identity', user_id: 'original-user', provider_id: 'original-provider', issuer: 'original-issuer', subject: 'original-subject', user_data: '{"custom":true}', name: null, email: null, avatar_url: null }])
      expect((await db.execute('SELECT * FROM account_access_tokens')).rows).toHaveLength(0)
    } finally { db.close() }
  })
})

