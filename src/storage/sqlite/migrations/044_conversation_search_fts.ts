import type { Client } from '@libsql/client'

/**
 * S1: conversation content full-text index (FTS5) + per-session sync watermark.
 *
 * Trigram is preferred so CJK and code substrings are searchable with plain
 * substring semantics; if the bundled SQLite does not expose the trigram
 * tokenizer we transparently fall back to the default unicode61 tokenizer and
 * record that fact in conversation_search_meta (short queries 1-2 chars use a
 * SQLite filter fallback either way).
 */
export async function up(client: Client, options: { preferTrigram?: boolean } = {}): Promise<void> {
  const preferTrigram = options.preferTrigram !== false
  let tokenizer: 'trigram' | 'unicode61' = 'unicode61'
  const baseColumns = `content, tenant_id UNINDEXED, session_id UNINDEXED, message_id UNINDEXED,
      turn_id UNINDEXED, run_id UNINDEXED, role UNINDEXED, created_at UNINDEXED`

  const existing = await client.execute("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name IN ('conversation_messages_fts', 'conversation_search_watermark', 'conversation_search_meta')")
  const existingNames = new Set(existing.rows.map(row => String(row.name)))
  const ftsSql = existing.rows.find(row => row.name === 'conversation_messages_fts')?.sql
  if (typeof ftsSql === 'string' && /tokenize\s*=\s*['"]?trigram/i.test(ftsSql)) tokenizer = 'trigram'

  if (!existingNames.has('conversation_messages_fts')) {
    if (preferTrigram) {
      try {
        await client.execute(`CREATE VIRTUAL TABLE conversation_messages_fts USING fts5(${baseColumns}, tokenize='trigram')`)
        tokenizer = 'trigram'
      } catch {
        // Fall through to the default tokenizer below.
      }
    }
    if (!existingNames.has('conversation_messages_fts')) {
      const check = await client.execute("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'conversation_messages_fts'")
      if (!check.rows.length) {
        await client.execute(`CREATE VIRTUAL TABLE conversation_messages_fts USING fts5(${baseColumns})`)
        tokenizer = 'unicode61'
      }
    }
  }

  await client.execute(`CREATE TABLE IF NOT EXISTS conversation_search_watermark (
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    backend TEXT NOT NULL,
    file_size INTEGER NOT NULL DEFAULT 0,
    byte_offset INTEGER NOT NULL DEFAULT 0,
    mtime_ms REAL NOT NULL DEFAULT 0,
    last_seq INTEGER NOT NULL DEFAULT 0,
    completeness TEXT NOT NULL DEFAULT 'complete',
    indexed_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    PRIMARY KEY (tenant_id, session_id)
  )`)

  await client.execute(`CREATE TABLE IF NOT EXISTS conversation_search_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`)
  const recorded = await client.execute({ sql: 'SELECT value FROM conversation_search_meta WHERE key = ?', args: ['fts_tokenizer'] })
  const actualFtsSql = (await client.execute("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'conversation_messages_fts'")).rows[0]?.sql
  if (typeof actualFtsSql === 'string' && /tokenize\s*=\s*['"]?trigram/i.test(actualFtsSql)) tokenizer = 'trigram'
  if (!recorded.rows.length) {
    await client.execute({ sql: 'INSERT OR REPLACE INTO conversation_search_meta (key, value) VALUES (?, ?)', args: ['fts_tokenizer', tokenizer] })
  }
}

/** Probe whether this SQLite build accepts the FTS5 trigram tokenizer. */
export async function detectTrigramSupport(client: Client): Promise<boolean> {
  try {
    await client.execute("CREATE VIRTUAL TABLE IF NOT EXISTS temp.__aether_trigram_probe USING fts5(x, tokenize='trigram')")
    await client.execute('DROP TABLE IF EXISTS temp.__aether_trigram_probe')
    return true
  } catch {
    return false
  }
}