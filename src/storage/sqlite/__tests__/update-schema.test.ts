import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb, peekAppliedSchema } from '../db.js'

const root = resolve('.e2e-tmp/update-schema')
let fixture: string
beforeEach(async () => {
  await closeDb()
  mkdirSync(root, { recursive: true })
  fixture = mkdtempSync(join(root, 'db-'))
  vi.stubEnv('AETHER_ASSOCIATED_DB', join(fixture, 'current.db'))
  vi.stubEnv('AETHER_GLOBAL_DIR', join(fixture, 'global'))
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
})
afterEach(async () => {
  await closeDb()
  vi.unstubAllEnvs()
  rmSync(fixture, { recursive: true, force: true, maxRetries: 3 })
})

it('publishes only a successful migration on the current SQLite epoch', async () => {
  const db = getDb()
  expect(peekAppliedSchema(db)).toBeNull()
  await db.execute('CREATE TABLE conversations(id INTEGER)')
  const failed = initDb()
  expect(peekAppliedSchema(db)).toBeNull()
  await expect(failed).rejects.toThrow()
  expect(peekAppliedSchema(db)).toBeNull()
  await db.execute('DROP TABLE conversations')
  await initDb()
  expect(peekAppliedSchema(db)).toEqual({ engineSchema: 46, engineProfile: 'full' })
  expect((await db.execute('PRAGMA table_info(agents)')).rows.some(row => row.name === 'reasoning_effort')).toBe(true)
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'coordination-only')
  expect(peekAppliedSchema(db)).toEqual({ engineSchema: 46, engineProfile: 'full' })
  db.reconnect()
  expect(peekAppliedSchema(db)).toBeNull()
  await closeDb()
  const next = getDb()
  expect(peekAppliedSchema(next)).toBeNull()
  await initDb()
  expect(peekAppliedSchema(next)).toEqual({ engineSchema: 46, engineProfile: 'coordination-only' })
  expect(peekAppliedSchema(db)).toBeNull()
  await closeDb()
  expect(peekAppliedSchema(next)).toBeNull()
})
