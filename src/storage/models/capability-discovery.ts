import { createHash } from 'node:crypto'
import type { Client } from '@libsql/client'
import { catalogProtocol, fetchCatalogCapabilities, type CatalogCapabilities } from '../../core/model-capabilities/discovery.js'
import { getDb } from '../sqlite/db.js'
import type { ModelConfig, ModelForUse } from '../sqlite/models.js'

// Bind while the encrypted credential (or gateway revision) is available. A
// masked last-four hint is not a credential identity. Never expose the binding in JSON.
const scope = Symbol('catalog scope')
type Subject = Pick<ModelConfig, 'id' | 'tenantId' | 'provider' | 'modelId' | 'modelKind' | 'apiFormat' | 'baseUrl'> & { [scope]?: string }
export function bindCatalogScope<T extends Subject>(model: T, version: unknown, headers?: unknown): T {
  const protocol = catalogProtocol(model)
  if (!protocol || (!version && !headers)) return model
  model[scope] = createHash('sha256').update(JSON.stringify([
    model.tenantId, model.id, model.provider, model.baseUrl, model.modelId, model.apiFormat, protocol, version, headers,
  ])).digest('hex')
  return model
}

// Independent of manual overrides and generation verification, including for file-backed models.
const schemas = new WeakMap<Client, Promise<unknown>>()
async function ready(): Promise<Client> {
  const db = getDb()
  let pending = schemas.get(db)
  if (!pending) {
    pending = db.execute(`CREATE TABLE IF NOT EXISTS model_catalog_capabilities (
      tenant_id TEXT NOT NULL, model_record_id TEXT NOT NULL, scope TEXT NOT NULL,
      facts TEXT NOT NULL, checked_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, model_record_id)
    )`)
    schemas.set(db, pending)
    pending.catch(() => schemas.delete(db))
  }
  await pending
  return db
}

export async function listCatalogCapabilities(models: Subject[]): Promise<Map<string, CatalogCapabilities>> {
  const result = new Map<string, CatalogCapabilities>()
  const scoped = models.filter(model => model[scope])
  if (!scoped.length) return result
  const tenant = scoped[0].tenantId
  const expected = new Map(scoped.filter(model => model.tenantId === tenant).map(model => [model.id, model[scope]]))
  try {
    const db = await ready()
    const { rows } = await db.execute({
      sql: 'SELECT model_record_id, scope, facts FROM model_catalog_capabilities WHERE tenant_id = ?' + (expected.size === 1 ? ' AND model_record_id = ?' : ''),
      args: expected.size === 1 ? [tenant, scoped[0].id] : [tenant],
    })
    for (const row of rows) {
      const id = String(row.model_record_id)
      if (row.scope !== expected.get(id)) continue
      const facts = JSON.parse(String(row.facts)) as CatalogCapabilities | null
      if (facts) result.set(id, facts)
    }
  } catch { /* Optional catalog data must not prevent a connection from working. */ }
  return result
}

export async function catalogCapabilitiesFor(
  model?: ModelForUse | null,
  request?: Partial<Pick<ModelForUse, 'provider' | 'apiKey' | 'baseUrl' | 'apiFormat' | 'extraHeaders'>> & { model?: string },
): Promise<CatalogCapabilities | undefined> {
  if (!model || !(model as Subject)[scope]) return undefined
  // A per-request credential/endpoint override is not the saved connection.
  // Imported gateways reject those overrides and always bind their own route.
  if (request && !model.gatewayId && (
    (request.model !== undefined && request.model !== model.modelId && request.model !== model.id)
    || (request.provider !== undefined && request.provider.toLowerCase() !== model.provider.toLowerCase())
    || (request.apiKey !== undefined && request.apiKey !== model.apiKey)
    || (request.baseUrl !== undefined && request.baseUrl !== model.baseUrl)
    || (request.apiFormat !== undefined && request.apiFormat !== model.apiFormat)
    || (request.extraHeaders !== undefined && request.extraHeaders !== model.extraHeaders)
  )) return undefined
  return (await listCatalogCapabilities([model])).get(model.id)
}

export async function refreshCatalogCapabilities(model: ModelForUse, credentials: Pick<ModelForUse, 'apiKey' | 'extraHeaders'> = model) {
  const binding = (model as Subject)[scope]
  if (!binding) return { status: 'unsupported' as const }
  const started = Date.now()
  try {
    const facts = await fetchCatalogCapabilities(model, credentials)
    const db = await ready()
    // A successful ID-only catalog clears old declarations. A failed fetch does
    // not. The timestamp also prevents a slow earlier refresh winning a race.
    const write = await db.execute({
      sql: `INSERT INTO model_catalog_capabilities (tenant_id, model_record_id, scope, facts, checked_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_id, model_record_id) DO UPDATE SET
            scope = excluded.scope, facts = excluded.facts, checked_at = excluded.checked_at
            WHERE excluded.checked_at >= model_catalog_capabilities.checked_at`,
      args: [model.tenantId, model.id, binding, JSON.stringify(facts ?? null), started],
    })
    if (write.rowsAffected) return { status: facts ? 'updated' as const : 'undeclared' as const, discoveredCapabilities: facts }
  } catch { /* No upstream error bodies, headers or URLs cross the API boundary. */ }
  return { status: 'unavailable' as const, discoveredCapabilities: await catalogCapabilitiesFor(model) }
}
