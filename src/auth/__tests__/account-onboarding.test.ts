/** First-run service onboarding: one deployment holder can create the first primary account once. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const fixtureRoot = path.resolve('.e2e-tmp', 'account-onboarding')
const fixture = path.join(fixtureRoot, randomUUID())
const gate = { 'x-aether-instance-token': 'onboarding-instance-token' }
let app: FastifyInstance
let database: typeof import('../../storage/sqlite/db.js')

beforeAll(async () => {
  fs.mkdirSync(fixture, { recursive: true })
  vi.stubEnv('DATA_DIR', path.join(fixture, 'onboarding.db'))
  vi.stubEnv('AUTH_ENABLED', 'true')
  vi.stubEnv('AETHER_INSTANCE_TOKEN', gate['x-aether-instance-token'])
  vi.stubEnv('AETHER_ACCOUNT_REGISTRATION', 'true')
  vi.stubEnv('AETHER_ACCOUNT_PROVIDERS_JSON', '[]')
  database = await import('../../storage/sqlite/db.js')
  await database.initDb()
  const middleware = await import('../../api/http/middleware.js')
  middleware.configureRequestAuthentication()
  app = Fastify({ logger: false })
  app.addHook('onRequest', middleware.authMiddlewareHook)
  const { accountRoutes } = await import('../../api/http/routes/accounts.js')
  const { externalAccountRoutes } = await import('../../api/http/routes/account-external.js')
  await app.register(accountRoutes)
  await app.register(externalAccountRoutes)
  await app.ready()
})

afterAll(async () => {
  await app?.close()
  await database?.closeDb()
  vi.unstubAllEnvs()
  const root = path.resolve('.e2e-tmp') + path.sep
  if (!fixture.startsWith(root)) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(fixture, { recursive: true, force: true })
})

describe('first-run service onboarding', () => {
  it('advertises the correct first-run path with or without the deployment gate', async () => {
    const discovery = await app.inject({ method: 'GET', url: '/auth/account/providers' })
    expect(discovery.statusCode).toBe(200)
    expect(discovery.json().data).toMatchObject({
      firstRun: true,
      bootstrapAvailable: false,
      bootstrapRequiresInstanceToken: true,
    })
    const response = await app.inject({ method: 'GET', url: '/auth/account/providers', headers: gate })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({
      firstRun: true,
      bootstrapAvailable: true,
      bootstrapRequiresInstanceToken: false,
    })
  })

  it('keeps first-run available when only the default tenant exists', async () => {
    const userId = randomUUID(), now = Date.now()
    await database.getDb().execute({
      sql: 'INSERT INTO users(id,tenant_id,name,created_at) VALUES(?,?,?,?)',
      args: [userId, 'default', '默认租户管理员', Math.floor(now / 1000)],
    })
    // A legacy/default API-key user may have a profile row after a later
    // login. That row is not evidence that the independent account has been
    // claimed and must not hide the first-run action.
    await database.getDb().execute({
      sql: 'INSERT INTO account_profiles(user_id,recovery_hash,roles,updated_at) VALUES(?,?,?,?)',
      args: [userId, 'default-profile-hash', '["admin"]', now],
    })
    const response = await app.inject({ method: 'GET', url: '/auth/account/providers', headers: gate })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({
      firstRun: true,
      bootstrapAvailable: true,
      bootstrapRequiresInstanceToken: false,
    })
  })

  it('creates and signs in the first primary account exactly once', async () => {
    const requests = Array.from({ length: 2 }, (_, index) => app.inject({
      method: 'POST', url: '/auth/account/bootstrap', headers: gate,
      remoteAddress: `192.0.2.${index + 10}`,
      payload: { name: '首位管理员', email: 'owner@example.test' },
    }))
    const responses = await Promise.all(requests)
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409])
    const accepted = responses.find(response => response.statusCode === 200)!
    const account = accepted.json().data
    expect(account.user).toMatchObject({ name: '首位管理员', email: 'owner@example.test', accountKind: 'primary', mainAccountActivated: true })
    expect(account.recoveryKey).toMatch(/^aether_recovery_/)
    expect(account.accessToken).toMatch(/^aether_session_/)

    const users = await database.getDb().execute(`SELECT u.id, u.tenant_id, q.child_limit, a.used_by
      FROM users u JOIN account_child_quotas q ON q.parent_id=u.id
      JOIN account_activation_codes a ON a.used_by=u.id`)
    expect(users.rows).toHaveLength(1)
    expect(Number(users.rows[0].child_limit)).toBe(5)
    expect((await app.inject({ method: 'GET', url: '/auth/account/providers', headers: gate })).json().data).toMatchObject({
      firstRun: false, bootstrapAvailable: false, bootstrapRequiresInstanceToken: false,
    })
  })

  it('does not allow first-run setup without the deployment gate', async () => {
    const discovery = await app.inject({ method: 'GET', url: '/auth/account/providers' })
    expect(discovery.statusCode).toBe(200)
    expect(discovery.json().data).toMatchObject({ firstRun: false, bootstrapAvailable: false })
    const response = await app.inject({ method: 'POST', url: '/auth/account/bootstrap', payload: {} })
    expect(response.statusCode).toBe(401)
    expect(response.body).not.toContain('aether_recovery_')
  })
})
