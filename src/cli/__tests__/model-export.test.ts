import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@libsql/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeDb } from '../../storage/sqlite/db.js'
import { runModelExport } from '../model-export.js'
import type { CliOptions } from '../args.js'

function options(sourceSqlite: string, globalDir: string): CliOptions {
  return {
    command: 'models-export', dataDir: path.join(globalDir, 'state', 'associations.db'), cwd: process.cwd(),
    tenantId: 'default', globalDir, sourceSqlite, apply: true, profile: 'code',
    showThinking: false, noTools: false, json: true,
  }
}

describe('model export source selection', () => {
  afterEach(async () => {
    await closeDb()
    vi.unstubAllEnvs()
  })

  it('opens the requested legacy database instead of cli-lite associations.db', async () => {
    const root = fs.mkdtempSync(path.resolve('.e2e-tmp', 'model-export-source-'))
    const source = path.join(root, 'legacy.db')
    const target = path.join(root, 'target')
    let sourceDb: ReturnType<typeof createClient> | undefined
    try {
      sourceDb = createClient({ url: `file:${source}` })
      await sourceDb.batch([
        { sql: `CREATE TABLE models (
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL,
          api_key TEXT NOT NULL, base_url TEXT NOT NULL, display_name TEXT, is_enabled INTEGER NOT NULL,
          version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
          capabilities TEXT, api_format TEXT
        )` },
        { sql: `CREATE TABLE model_whitelists (
          id INTEGER PRIMARY KEY, provider TEXT NOT NULL, model_id TEXT NOT NULL, thinking_mode INTEGER NOT NULL,
          thinking_config TEXT, response_thinking_field TEXT, created_at INTEGER NOT NULL DEFAULT 0
        )` },
        { sql: `INSERT INTO models (id, tenant_id, provider, model_id, api_key, base_url, display_name, is_enabled, created_at, updated_at)
          VALUES ('source-model', 'default', 'deepseek', 'deepseek-fixture', 'not-a-decryptable-secret', 'https://example.test', 'Fixture', 1, 10, 20)` },
      ], 'write')
      vi.stubEnv('AETHER_ASSOCIATED_DB', path.join(root, 'wrong-associations.db'))
      vi.stubEnv('AETHER_SQLITE_MODE', 'memory')
      vi.stubEnv('DATA_DIR', path.join(root, 'ignored-data.db'))

      await expect(runModelExport(options(source, target))).resolves.toBe(0)

      const document = JSON.parse(fs.readFileSync(path.join(target, 'models.json'), 'utf8')) as { models: Array<{ id: string; modelId: string }> }
      expect(document.models).toEqual([expect.objectContaining({ id: 'source-model', modelId: 'deepseek-fixture' })])
      expect(process.env.AETHER_ASSOCIATED_DB).toBe(path.join(root, 'wrong-associations.db'))
      expect(process.env.AETHER_SQLITE_MODE).toBe('memory')
    } finally {
      await (sourceDb as { close?: () => Promise<void> } | undefined)?.close?.()
      await closeDb()
      if (path.dirname(root) !== path.resolve('.e2e-tmp') || !path.basename(root).startsWith('model-export-source-')) throw new Error('Unsafe fixture cleanup')
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
  })
})

