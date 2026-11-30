/**
 * Stable machine-readable contract shared by the protected `/config` endpoint,
 * the CLI diagnostics view, Desktop settings and remote Engine clients.
 *
 * The contract intentionally describes the envelope and provenance shape, not
 * every provider-specific value.  New fields may be added without breaking
 * clients; changing the meaning of an existing field requires a version bump.
 */
export const AETHER_CONFIG_CONTRACT_ID = 'aether.engine.config'
export const AETHER_CONFIG_CONTRACT_VERSION = 1
export const AETHER_CONFIG_CONTRACT_SCHEMA = `aether://config-contract/v${AETHER_CONFIG_CONTRACT_VERSION}`

export interface AetherConfigContractDescriptor {
  id: typeof AETHER_CONFIG_CONTRACT_ID
  version: typeof AETHER_CONFIG_CONTRACT_VERSION
  schema: typeof AETHER_CONFIG_CONTRACT_SCHEMA
}

export const AETHER_CONFIG_CONTRACT: AetherConfigContractDescriptor = Object.freeze({
  id: AETHER_CONFIG_CONTRACT_ID,
  version: AETHER_CONFIG_CONTRACT_VERSION,
  schema: AETHER_CONFIG_CONTRACT_SCHEMA,
})

/**
 * JSON Schema for the response body inside the normal API `data` envelope.
 * `additionalProperties` stays open because provider/model fields are allowed
 * to grow without forcing every older CLI/Desktop client to upgrade first.
 */
export const AETHER_CONFIG_JSON_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: AETHER_CONFIG_CONTRACT_SCHEMA,
  title: 'Aether Engine configuration contract',
  type: 'object',
  required: ['contract', 'launchContract', 'workspace', 'effective', 'agents', 'policy', 'instructions', 'resources'],
  properties: {
    contract: { $ref: '#/$defs/contract' },
    launchContract: { type: 'object', additionalProperties: true },
    workspace: {
      type: 'object',
      required: ['scope', 'workspaceRoot'],
      properties: {
        scope: { enum: ['engine', 'session'] },
        sessionId: { type: 'string' },
        workspaceRoot: { type: 'string' },
        bindingEpoch: { type: 'string' },
        bound: { type: 'boolean' },
      },
      additionalProperties: true,
    },
    effective: {
      type: 'object',
      required: ['environment'],
      properties: {
        environment: {
          type: 'object',
          required: ['values', 'fields', 'warnings', 'diagnostics'],
          properties: {
            values: { type: 'object', additionalProperties: { type: 'string' } },
            fields: { type: 'object', additionalProperties: { type: 'object', additionalProperties: true } },
            warnings: { type: 'array', items: { type: 'string' } },
            diagnostics: {
              type: 'array',
              items: {
                type: 'object',
                required: ['file', 'scope', 'kind', 'message'],
                properties: {
                  file: { type: 'string' },
                  scope: { enum: ['user', 'profile', 'project', 'managed'] },
                  kind: { enum: ['invalid-json', 'unknown-key', 'disallowed-key', 'unknown-env-key'] },
                  key: { type: 'string' },
                  message: { type: 'string' },
                },
                additionalProperties: false,
              },
            },
          },
          additionalProperties: true,
        },
      },
      additionalProperties: true,
    },
    agents: { type: 'object', additionalProperties: true },
    policy: { type: 'object', additionalProperties: true },
    instructions: { type: 'object', additionalProperties: true },
    resources: {
      type: 'object',
      required: ['mcp', 'skills'],
      properties: {
        mcp: { type: 'object', additionalProperties: true },
        skills: { type: 'object', additionalProperties: true },
      },
      additionalProperties: true,
    },
  },
  $defs: {
    contract: {
      type: 'object',
      required: ['id', 'version', 'schema'],
      properties: {
        id: { const: AETHER_CONFIG_CONTRACT_ID },
        version: { const: AETHER_CONFIG_CONTRACT_VERSION },
        schema: { const: AETHER_CONFIG_CONTRACT_SCHEMA },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: true,
})

export type AetherConfigJsonSchema = typeof AETHER_CONFIG_JSON_SCHEMA
export type AetherConfigContractCheckStatus = 'missing' | 'compatible' | 'unknown-id' | 'unsupported-version' | 'schema-mismatch'

export interface AetherConfigContractCheck {
  status: AetherConfigContractCheckStatus
  id?: string
  version?: number | string
  schema?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Check only the stable descriptor so older clients can keep reading additive
 * fields while still warning when a newer or unrelated Engine is connected.
 */
export function inspectAetherConfigContract(value: unknown): AetherConfigContractCheck {
  if (!isRecord(value)) return { status: 'missing' }
  const launchContract = isRecord(value.launchContract) ? value.launchContract : undefined
  const raw = isRecord(value.contract) ? value.contract : launchContract && isRecord(launchContract.configContract) ? launchContract.configContract : undefined
  if (!raw) return { status: 'missing' }
  const id = typeof raw.id === 'string' ? raw.id : undefined
  const version = typeof raw.version === 'number' || typeof raw.version === 'string' ? raw.version : undefined
  const schema = typeof raw.schema === 'string' ? raw.schema : undefined
  if (id !== AETHER_CONFIG_CONTRACT_ID) return { status: 'unknown-id', id, version, schema }
  if (version !== AETHER_CONFIG_CONTRACT_VERSION) return { status: 'unsupported-version', id, version, schema }
  if (schema !== AETHER_CONFIG_CONTRACT_SCHEMA) return { status: 'schema-mismatch', id, version, schema }
  return { status: 'compatible', id, version, schema }
}
