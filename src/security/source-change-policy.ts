import { getDb } from '../storage/sqlite/db.js'

/** Directory-level source change protection (write confirmation cards &
 * cross-session build waits) is opt-in and defaults to off so parallel
 * sessions editing different files in one workspace never block each other.
 * Single-file expectedHash optimistic locking always stays active. */
export const DEFAULT_SOURCE_CHANGE_PROTECTION = false

/** Maximum consecutive WRITE_VERSION_CONFLICT retries per file within one turn
 * before the tool stops asking the model to re-read and retry. */
export const MAX_CONFLICT_RETRIES_PER_FILE = 5

const MAX_TRACKED_TURNS = 512
const conflictCounts = new Map<string, Map<string, number>>()

let cachedEnabled: boolean | undefined
let tableReady = false

async function ensureTable(): Promise<void> {
  if (tableReady) return
  const db = getDb()
  await db.execute(`CREATE TABLE IF NOT EXISTS source_change_policies (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`)
  tableReady = true
}

export async function loadSourceChangeProtection(): Promise<boolean> {
  if (cachedEnabled !== undefined) return cachedEnabled
  try {
    await ensureTable()
    const db = getDb()
    const res = await db.execute('SELECT enabled FROM source_change_policies WHERE id = 1')
    if (res.rows.length > 0) {
      cachedEnabled = Number(res.rows[0].enabled) === 1
      return cachedEnabled
    }
  } catch { /* DB not initialized (e.g. isolated unit tests); fall back to default */ }
  cachedEnabled = DEFAULT_SOURCE_CHANGE_PROTECTION
  return cachedEnabled
}

export async function saveSourceChangeProtection(enabled: boolean): Promise<boolean> {
  const normalized = Boolean(enabled)
  cachedEnabled = normalized
  try {
    await ensureTable()
    const db = getDb()
    await db.execute({
      sql: `INSERT INTO source_change_policies (id, enabled, updated_at) VALUES (1, ?, unixepoch())
            ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = unixepoch()`,
      args: [normalized ? 1 : 0],
    })
  } catch { /* Keep in-memory value when DB is unavailable in isolated tests */ }
  return normalized
}

export function isSourceChangeProtectionEnabled(): Promise<boolean> {
  return loadSourceChangeProtection()
}

export function setSourceChangeProtectionForTest(enabled: boolean | undefined): void {
  cachedEnabled = enabled
}

export function recordWriteVersionConflict(
  turnKey: string,
  canonicalPath: string,
): { count: number; limit: number; exhausted: boolean } {
  let perFile = conflictCounts.get(turnKey)
  if (!perFile) {
    if (conflictCounts.size >= MAX_TRACKED_TURNS) {
      const oldest = conflictCounts.keys().next().value
      if (oldest !== undefined) conflictCounts.delete(oldest)
    }
    perFile = new Map()
    conflictCounts.set(turnKey, perFile)
  }
  const count = (perFile.get(canonicalPath) ?? 0) + 1
  perFile.set(canonicalPath, count)
  return { count, limit: MAX_CONFLICT_RETRIES_PER_FILE, exhausted: count > MAX_CONFLICT_RETRIES_PER_FILE }
}

export function clearWriteVersionConflict(turnKey: string, canonicalPath: string): void {
  const perFile = conflictCounts.get(turnKey)
  if (!perFile) return
  perFile.delete(canonicalPath)
  if (perFile.size === 0) conflictCounts.delete(turnKey)
}

export function resetWriteVersionConflictsForTest(): void {
  conflictCounts.clear()
}
