import type { Client } from '@libsql/client'

/**
 * Extend model_kind to all four categories ('chat', 'image', 'video', 'audio')
 * and add media_config JSON column on models. Rebuilds existing tables atomically
 * because SQLite cannot relax column CHECK constraints via ALTER TABLE.
 */
export async function up(client: Client): Promise<void> {
  const tx = await client.transaction('write')
  try {
    const modelsMeta = await tx.execute("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'models'")
    const modelsSql = String(modelsMeta.rows[0]?.sql ?? '')
    if (modelsSql && (!modelsSql.includes("'video'") || !modelsSql.includes('media_config'))) {
      const info = await tx.execute('PRAGMA table_info(models)')
      const cols = new Set(info.rows.map(row => String(row.name)))
      await tx.execute(`CREATE TABLE models_043_next (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        api_key TEXT NOT NULL,
        base_url TEXT NOT NULL,
        display_name TEXT,
        is_enabled INTEGER NOT NULL DEFAULT 0,
        version TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        deleted_at INTEGER,
        capabilities TEXT,
        api_format TEXT NOT NULL DEFAULT 'auto' CHECK (api_format IN ('auto', 'openai', 'anthropic', 'openai-responses')),
        model_kind TEXT CHECK (model_kind IS NULL OR model_kind IN ('chat', 'image', 'video', 'audio')),
        image_host_model TEXT CHECK (image_host_model IS NULL OR (length(image_host_model) BETWEEN 1 AND 256 AND image_host_model <> model_id AND (model_kind IS NULL OR model_kind = 'image'))),
        image_headers TEXT,
        media_config TEXT,
        UNIQUE(tenant_id, provider, model_id)
      )`)
      const selectCols = [
        'id', 'tenant_id', 'provider', 'model_id', 'api_key', 'base_url', 'display_name',
        'is_enabled', 'version', 'created_at', 'updated_at', 'deleted_at',
        cols.has('capabilities') ? 'capabilities' : 'NULL',
        cols.has('api_format') ? 'api_format' : "'auto'",
        cols.has('model_kind') ? 'model_kind' : 'NULL',
        cols.has('image_host_model') ? 'image_host_model' : 'NULL',
        cols.has('image_headers') ? 'image_headers' : 'NULL',
        cols.has('media_config') ? 'media_config' : 'NULL',
      ]
      await tx.execute(
        `INSERT INTO models_043_next (id, tenant_id, provider, model_id, api_key, base_url, display_name, is_enabled, version, created_at, updated_at, deleted_at, capabilities, api_format, model_kind, image_host_model, image_headers, media_config)
         SELECT ${selectCols.join(', ')} FROM models`,
      )
      await tx.execute('DROP TABLE models')
      await tx.execute('ALTER TABLE models_043_next RENAME TO models')
      await tx.execute('CREATE INDEX IF NOT EXISTS idx_models_tenant ON models(tenant_id)')
    }

    const gatewayModelsMeta = await tx.execute("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'model_gateway_models'")
    const gatewayModelsSql = String(gatewayModelsMeta.rows[0]?.sql ?? '')
    if (gatewayModelsSql && !gatewayModelsSql.includes("'video'")) {
      const info = await tx.execute('PRAGMA table_info(model_gateway_models)')
      const cols = new Set(info.rows.map(row => String(row.name)))
      await tx.execute(`CREATE TABLE model_gateway_models_043_next (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        gateway_id TEXT NOT NULL REFERENCES model_gateways(id),
        model_id TEXT NOT NULL,
        display_name TEXT,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        capabilities TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        deleted_at INTEGER,
        model_kind TEXT CHECK (model_kind IS NULL OR model_kind IN ('chat', 'image', 'video', 'audio')),
        image_host_model TEXT CHECK (image_host_model IS NULL OR (length(image_host_model) BETWEEN 1 AND 256 AND image_host_model <> model_id AND (model_kind IS NULL OR model_kind = 'image'))),
        UNIQUE(tenant_id, gateway_id, model_id)
      )`)
      const selectCols = [
        'id', 'tenant_id', 'gateway_id', 'model_id', 'display_name', 'is_enabled',
        'capabilities', 'created_at', 'updated_at', 'deleted_at',
        cols.has('model_kind') ? 'model_kind' : 'NULL',
        cols.has('image_host_model') ? 'image_host_model' : 'NULL',
      ]
      await tx.execute(
        `INSERT INTO model_gateway_models_043_next (id, tenant_id, gateway_id, model_id, display_name, is_enabled, capabilities, created_at, updated_at, deleted_at, model_kind, image_host_model)
         SELECT ${selectCols.join(', ')} FROM model_gateway_models`,
      )
      await tx.execute('DROP TABLE model_gateway_models')
      await tx.execute('ALTER TABLE model_gateway_models_043_next RENAME TO model_gateway_models')
      await tx.execute('CREATE INDEX IF NOT EXISTS idx_model_gateway_models_tenant ON model_gateway_models(tenant_id, deleted_at)')
    }

    await tx.commit()
  } catch (error) {
    await tx.rollback().catch(() => undefined)
    throw error
  } finally {
    tx.close()
  }
}
