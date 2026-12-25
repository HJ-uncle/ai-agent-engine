import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createFixtureDirectory, removeFixtureDirectory } from '../../__tests__/fixture-directory.js'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeDb } from '../../storage/sqlite/db.js'
import { runModelExport } from '../model-export.js'
import type { CliOptions } from '../args.js'

vi.mock('../../env.js', () => ({}))
vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'a1'.repeat(32) })

function options(sourceSqlite: string, globalDir: string): CliOptions {
  return {
    command: 'models-export', dataDir: path.join(globalDir, 'state', 'associations.db'), cwd: process.cwd(),
    tenantId: 'default', globalDir, sourceSqlite, apply: true, profile: 'general',
    showThinking: false, noTools: false, json: true,
  }
}

describe('model export source selection', () => {
  afterEach(async () => {
    await closeDb()
    vi.unstubAllEnvs()
  })

  it('opens the requested legacy database instead of cli-lite associations.db', async () => {
    const root = createFixtureDirectory('model-export-source')
    const source = path.join(root, 'legacy.db')
    const target = path.join(root, 'target')
    let sourceDb: LocalSqliteProcessClient | undefined
    try {
      sourceDb = new LocalSqliteProcessClient({ url: `file:${source}` })
      await sourceDb.batch([
        { sql: `CREATE TABLE models (
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL,
          api_key TEXT NOT NULL, base_url TEXT NOT NULL, display_name TEXT, is_enabled INTEGER NOT NULL,
          version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
          capabilities TEXT, api_format TEXT, model_kind TEXT, image_headers TEXT
        )` },
        { sql: `CREATE TABLE model_whitelists (
          id INTEGER PRIMARY KEY, provider TEXT NOT NULL, model_id TEXT NOT NULL, thinking_mode INTEGER NOT NULL,
          thinking_config TEXT, response_thinking_field TEXT, created_at INTEGER NOT NULL DEFAULT 0
        )` },
        { sql: `INSERT INTO models (id, tenant_id, provider, model_id, api_key, base_url, display_name, is_enabled, created_at, updated_at)
          VALUES ('source-model', 'default', 'deepseek', 'deepseek-fixture', 'not-a-decryptable-secret', 'https://example.test', 'Fixture', 1, 10, 20)` },
      ], 'write')
      const { encryptImageHeaders } = await import('../../storage/models/credential-view.js')
      const headerValue = randomUUID(), imageUrl = 'https://images.example.test/v1'
      const stored = encryptImageHeaders(imageUrl, { 'x-project': headerValue })!
      await sourceDb.execute({ sql: `INSERT INTO models (id, tenant_id, provider, model_id, api_key, base_url, is_enabled, created_at, updated_at, model_kind, image_headers)
        VALUES ('source-image', 'default', 'custom', 'fixture-draw', '', ?, 1, 10, 20, 'image', ?)`, args: [imageUrl, stored] })
      // Release the native file owner before the export reopens the legacy database on Windows.
      expect((await sourceDb.closeWithReceipt()).healthy).toBe(true)
      sourceDb = undefined
      vi.stubEnv('AETHER_ASSOCIATED_DB', path.join(root, 'wrong-associations.db'))
      vi.stubEnv('AETHER_SQLITE_MODE', 'memory')
      vi.stubEnv('DATA_DIR', path.join(root, 'ignored-data.db'))
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      const errorOutput = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      try {
        await expect(runModelExport({ ...options(source, target), apply: false })).resolves.toBe(0)
        expect(fs.existsSync(path.join(target, 'models.json'))).toBe(false)
        await expect(runModelExport(options(source, target))).resolves.toBe(0)
        expect(output.mock.calls.some(([value]) => String(value).includes('"exported": 2'))).toBe(true)
        for (const [value] of [...output.mock.calls, ...errorOutput.mock.calls]) {
          expect(String(value).includes(headerValue)).toBe(false)
          expect(String(value).includes(stored)).toBe(false)
        }
      } finally { output.mockRestore(); errorOutput.mockRestore() }
      const written = fs.readFileSync(path.join(target, 'models.json'), 'utf8')
      const document = JSON.parse(written) as { models: Array<{ id: string; modelId: string }> }
      expect(document.models).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'source-model', modelId: 'deepseek-fixture' }),
        expect.objectContaining({ id: 'source-image', modelId: 'fixture-draw', modelKind: 'image' })]))
      expect(written.includes(headerValue)).toBe(false); expect(written.includes(stored)).toBe(false)
      const secretFile = path.join(target, 'secrets', 'models.json')
      expect(fs.existsSync(secretFile)).toBe(false)
      expect(process.env.AETHER_ASSOCIATED_DB).toBe(path.join(root, 'wrong-associations.db'))
      expect(process.env.AETHER_SQLITE_MODE).toBe('memory')
    } finally {
      if (sourceDb) expect((await sourceDb.closeWithReceipt()).healthy).toBe(true)
      await closeDb()
      removeFixtureDirectory(root)
    }
  })
})

