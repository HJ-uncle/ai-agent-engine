import Fastify from 'fastify'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settingsRoutes } from '../settings.js'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { systemConfigStore } from '../../../../storage/sqlite/system-config.js'
import { getSubagentConcurrencyLimit, setSubagentConcurrencyLimit } from '../../../../core/subagent/runner.js'
import { MANAGED_KEYS } from '../../../../core/aether-config.js'
import type { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'

describe('subagent concurrency is not a product configuration field', () => {
  let directory: string
  let app: ReturnType<typeof Fastify>
  beforeEach(async () => {
    await closeDb()
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-subagent-settings-'))
    vi.stubEnv('DATA_DIR', path.join(directory, 'agent.db'))
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('SUBAGENT_CONCURRENCY_LIMIT', '')
    await initDb()
    app = Fastify(); await app.register(settingsRoutes)
  })
  afterEach(async () => {
    await app.close()
    const db = getDb() as LocalSqliteProcessClient
    closeDb(); await db.whenClosed(); vi.unstubAllEnvs()
    if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith('aether-subagent-settings-')) throw new Error('Unsafe fixture cleanup')
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  it('does not expose the removed concurrency field in settings', async () => {
    const response = await app.inject({ method: 'GET', url: '/settings' })
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data).not.toHaveProperty('SUBAGENT_CONCURRENCY_LIMIT')
    expect(data.subagentConcurrency).toMatchObject({ defaultLimit: 5, min: 1, effectiveLimit: 5, hotReload: true })
    expect(data.subagentConcurrency.max).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('treats the concurrency field as an in-memory runtime queue override', async () => {
    const response = await app.inject({ method: 'PUT', url: '/settings', payload: { SUBAGENT_CONCURRENCY_LIMIT: 2500 } })
    expect(response.statusCode).toBe(200)
    expect(await systemConfigStore.get('SUBAGENT_CONCURRENCY_LIMIT')).toBeNull()
    expect(process.env.SUBAGENT_CONCURRENCY_LIMIT).toBe('')
    expect(getSubagentConcurrencyLimit()).toBe(2500)
    const current = await app.inject({ method: 'GET', url: '/settings' })
    expect(current.json().data.subagentConcurrency.effectiveLimit).toBe(2500)
  })
})

