import { createClient } from '@libsql/client'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { configureInstanceToken } from '../../../../auth/instance-token.js'
import { configureDesktopOwnership } from '../../desktop-ownership.js'
import { registerUpdateReadiness } from '../update-readiness.js'

const peek = vi.hoisted(() => vi.fn())
vi.mock('../../../../storage/sqlite/db.js', () => ({ peekOpenDb: peek, peekAppliedSchema: () => null }))
vi.mock('../../../../runtime/identity.js', () => ({ getRuntimeIdentity: () => ({ instanceId: 'test' }) }))

it('only the desktop owner gets an aggregate idle snapshot, failing closed on missing storage', async () => {
  const db = createClient({ url: 'file::memory:' }), app = Fastify()
  const busy = vi.fn(() => false)
  configureDesktopOwnership(true, '127.0.0.1', false)
  configureInstanceToken('fixture')
  registerUpdateReadiness(app, busy)
  peek.mockReturnValue(db)
  const run = (token = 'fixture') => app.inject({ url: '/desktop/update-readiness', remoteAddress: '127.0.0.1', headers: { 'x-aether-instance-token': token } })
  try {
    expect((await run('wrong')).statusCode).toBe(403)
    expect(peek).not.toHaveBeenCalled()
    const unavailable = await run()
    expect(unavailable.statusCode).toBe(503)
    expect(unavailable.json().data).toEqual({ idle: false, engineSchema: null, engineProfile: null })
    await db.execute('CREATE TABLE root_runs(state TEXT)')
    const statuses = { subagent_runs: 'queued', jobs: 'pending', cron_runs: 'claimed', command_jobs: 'cancelling', media_jobs: 'polling', media_export_jobs: 'running' }
    for (const table of Object.keys(statuses)) await db.execute(`CREATE TABLE ${table}(status TEXT)`)
    expect((await run()).json().data).toEqual({ version: 1, instanceId: 'test', idle: true, engineSchema: null, engineProfile: null })
    for (const [table, status] of Object.entries(statuses)) {
      await db.execute({ sql: `INSERT INTO ${table} VALUES (?)`, args: [status] })
      expect((await run()).json().data.idle).toBe(false)
      await db.execute(`DELETE FROM ${table}`)
    }
    for (const status of ['running', 'waiting', 'unknown', null]) {
      await db.execute({ sql: 'INSERT INTO root_runs VALUES (?)', args: [JSON.stringify({ status })] })
      expect((await run()).json().data.idle).toBe(false)
      await db.execute('DELETE FROM root_runs')
    }
    busy.mockReturnValueOnce(false).mockReturnValueOnce(true)
    expect((await run()).json().data.idle).toBe(false)
    expect((await run()).json().data.idle).toBe(true)
  } finally {
    await app.close(); db.close(); configureDesktopOwnership(false, undefined, true); configureInstanceToken(undefined)
  }
})
