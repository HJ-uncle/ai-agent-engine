// Covers HTTP defaults and the policy used by commands, including configured and tenant-local overrides.
import Fastify from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { securityRoutes } from '../security.js'
import { MANAGED_KEYS } from '../../../../core/runtime-profile.js'
import { clearSecurityMode, getSecurityMode, policyEngine, setSecurityMode } from '../../../../security/policy-engine.js'
import { closeDb, initDb } from '../../../../storage/sqlite/db.js'

describe('security mode defaults', () => {
  const sessionId = 'security-default-fixture'
  let app: ReturnType<typeof Fastify>

  beforeAll(async () => { await initDb() })
  afterAll(() => { closeDb() })
  beforeEach(async () => {
    vi.stubEnv('DEFAULT_SECURITY_MODE', undefined)
    app = Fastify()
    await app.register(securityRoutes)
    await app.ready()
  })
  afterEach(async () => {
    await app.close()
    clearSecurityMode('default', sessionId)
    clearSecurityMode('another-tenant', sessionId)
    MANAGED_KEYS.delete('DEFAULT_SECURITY_MODE')
    vi.unstubAllEnvs()
  })

  async function readMode() {
    const response = await app.inject({ method: 'GET', url: `/security/mode?sessionId=${sessionId}` })
    expect(response.statusCode).toBe(200)
    return response.json().data.mode
  }

  it('exposes a dry-run policy check without changing the session mode', async () => {
    setSecurityMode('default', sessionId, 'safe')
    const response = await app.inject({
      method: 'POST',
      url: '/security/policy/check',
      payload: { command: 'rm', args: ['fixture.txt'], sessionId },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      code: 200,
      data: { securityMode: 'safe', decision: { action: 'deny' }, hardBoundary: 'delete-command' },
    })
    expect(getSecurityMode('default', sessionId)).toBe('safe')
  })

  it('uses standard in both the API and runtime when no default was configured', async () => {
    expect(await readMode()).toBe('standard')
    expect(getSecurityMode('default', sessionId)).toBe('standard')
    const normal = await policyEngine.evaluate({ tenantId: 'default', sessionId, command: 'aether-fixture-command', args: [] })
    expect(normal.action).toBe('allow')
    const hardBoundary = await policyEngine.evaluate({ tenantId: 'default', sessionId, command: 'rm', args: ['fixture.txt'] })
    expect(hardBoundary.action).toBe('deny')
  })

  it.each(['safe', 'standard', 'full-access'] as const)('keeps an explicitly configured %s default', async mode => {
    vi.stubEnv('DEFAULT_SECURITY_MODE', mode)
    expect(await readMode()).toBe(mode)
    expect(getSecurityMode('default', sessionId)).toBe(mode)
  })

  it.each(['', 'standrad', 'STANDARD'])('fails closed for malformed explicit configuration %j', async value => {
    vi.stubEnv('DEFAULT_SECURITY_MODE', value)
    expect(await readMode()).toBe('safe')
    const unknown = await policyEngine.evaluate({ tenantId: 'default', sessionId, command: 'aether-fixture-command', args: [] })
    expect(unknown.action).toBe('ask')
  })

  it.each(['safe', 'standard', 'full-access'] as const)('keeps an explicit session %s choice scoped to its tenant', async mode => {
    setSecurityMode('default', sessionId, mode)
    expect(await readMode()).toBe(mode)
    expect(getSecurityMode('another-tenant', sessionId)).toBe('standard')
    vi.stubEnv('DEFAULT_SECURITY_MODE', 'safe')
    expect(await readMode()).toBe(mode)
    expect(getSecurityMode('another-tenant', sessionId)).toBe('safe')
  })

  it('blocks runtime mode changes when DEFAULT_SECURITY_MODE is locked by managed settings', async () => {
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('DEFAULT_SECURITY_MODE', 'safe')
    MANAGED_KEYS.add('DEFAULT_SECURITY_MODE')

    const denied = await app.inject({
      method: 'PUT',
      url: '/security/mode',
      payload: { sessionId, mode: 'standard' },
    })
    expect(denied.statusCode).toBe(403)
    expect(denied.json().code).toBe(40300)
    expect(getSecurityMode('default', sessionId)).toBe('safe')

    const sameMode = await app.inject({
      method: 'PUT',
      url: '/security/mode',
      payload: { sessionId, mode: 'safe' },
    })
    expect(sameMode.statusCode).toBe(200)
    expect(sameMode.json().data).toEqual({ sessionId, mode: 'safe' })
  })
})
