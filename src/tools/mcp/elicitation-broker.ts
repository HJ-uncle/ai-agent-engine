import { randomUUID } from 'node:crypto'
import { Ajv, type ValidateFunction } from 'ajv'
import type { AgentContext } from '../../core/agent-context/index.js'
import { MCPJsonRpcError, type McpElicitationWireEvent } from './types.js'

export type McpElicitationAction = 'accept' | 'decline' | 'cancel'

export type McpElicitationResult =
  | { action: 'accept'; content: Record<string, unknown> }
  | { action: 'decline' | 'cancel' }

export interface McpElicitationRespondInput {
  action: McpElicitationAction
  content?: Record<string, unknown>
}

export interface McpElicitationActor {
  tenantId: string
  sessionId?: string
}

export type McpElicitationRespondOutcome =
  | { ok: true; requestId: string; action: McpElicitationAction }
  | { ok: false; code: 40001 | 40300 | 40400; message: string }

export interface McpElicitationRequestParams {
  serverId: string
  serverName: string
  params: Record<string, unknown> | undefined
  ctx?: AgentContext
  timeoutMs?: number
}

const MAX_ELICITATION_PROPERTIES = 32
const DEFAULT_ELICITATION_TIMEOUT_MS = 120_000
const ALLOWED_SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean'])
const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  '$ref',
  '$dynamicRef',
  '$id',
  '$defs',
  'definitions',
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'patternProperties',
  'dependencies',
  'dependentSchemas',
  'if',
  'then',
  'else',
])
const FORBIDDEN_PROPERTY_KEYS = new Set([
  '$ref',
  '$dynamicRef',
  '$id',
  '$schema',
  '$defs',
  'definitions',
  'properties',
  'items',
  'prefixItems',
  'additionalProperties',
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'patternProperties',
  'dependencies',
  'dependentSchemas',
  'if',
  'then',
  'else',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createAjv(): Ajv {
  return new Ajv({
    allErrors: true,
    strict: false,
    coerceTypes: false,
    useDefaults: false,
    removeAdditional: false,
  })
}

export function validateAndCompileElicitationSchema(
  schema: unknown,
): { schema: Record<string, unknown>; validate: ValidateFunction } {
  if (!isPlainObject(schema)) {
    throw new MCPJsonRpcError(-32602, 'Invalid params: requestedSchema must be an object')
  }

  for (const key of FORBIDDEN_TOP_LEVEL_KEYS) {
    if (key in schema) {
      throw new MCPJsonRpcError(-32602, `Invalid params: requestedSchema forbids "${key}"`)
    }
  }

  if ('$schema' in schema) {
    const rawSchemaUri = schema.$schema
    if (typeof rawSchemaUri !== 'string' || /:\/\/|^urn:/i.test(rawSchemaUri) || rawSchemaUri.trim().length > 0) {
      throw new MCPJsonRpcError(-32602, 'Invalid params: external $schema URI is not allowed in requestedSchema')
    }
  }

  if (schema.type !== 'object') {
    throw new MCPJsonRpcError(-32602, 'Invalid params: requestedSchema top-level type must be "object"')
  }

  if ('additionalProperties' in schema && typeof schema.additionalProperties !== 'boolean') {
    throw new MCPJsonRpcError(-32602, 'Invalid params: requestedSchema additionalProperties must be a boolean')
  }

  const rawProperties = schema.properties
  if (rawProperties !== undefined && !isPlainObject(rawProperties)) {
    throw new MCPJsonRpcError(-32602, 'Invalid params: requestedSchema.properties must be an object')
  }

  const properties = rawProperties ?? {}
  const propEntries = Object.entries(properties)
  if (propEntries.length > MAX_ELICITATION_PROPERTIES) {
    throw new MCPJsonRpcError(
      -32602,
      `Invalid params: requestedSchema.properties exceeds maximum of ${MAX_ELICITATION_PROPERTIES}`,
    )
  }

  for (const [propName, propDef] of propEntries) {
    if (!isPlainObject(propDef)) {
      throw new MCPJsonRpcError(-32602, `Invalid params: property "${propName}" schema must be an object`)
    }
    for (const forbidden of FORBIDDEN_PROPERTY_KEYS) {
      if (forbidden in propDef) {
        throw new MCPJsonRpcError(-32602, `Invalid params: property "${propName}" forbids "${forbidden}"`)
      }
    }
    if (typeof propDef.type !== 'string' || !ALLOWED_SCALAR_TYPES.has(propDef.type)) {
      throw new MCPJsonRpcError(
        -32602,
        `Invalid params: property "${propName}" must use scalar type (string/number/integer/boolean)`,
      )
    }
    if ('enum' in propDef) {
      if (!Array.isArray(propDef.enum)) {
        throw new MCPJsonRpcError(-32602, `Invalid params: property "${propName}".enum must be an array`)
      }
      for (const item of propDef.enum) {
        const validScalar =
          (propDef.type === 'string' && typeof item === 'string')
          || (propDef.type === 'boolean' && typeof item === 'boolean')
          || (propDef.type === 'number' && typeof item === 'number' && Number.isFinite(item))
          || (propDef.type === 'integer' && typeof item === 'number' && Number.isInteger(item))
        if (!validScalar) {
          throw new MCPJsonRpcError(
            -32602,
            `Invalid params: property "${propName}".enum contains value incompatible with "${propDef.type}"`,
          )
        }
      }
    }
  }

  if ('required' in schema) {
    if (!Array.isArray(schema.required) || !schema.required.every(item => typeof item === 'string')) {
      throw new MCPJsonRpcError(-32602, 'Invalid params: requestedSchema.required must be an array of strings')
    }
    for (const reqKey of schema.required) {
      if (!(reqKey in properties)) {
        throw new MCPJsonRpcError(-32602, `Invalid params: required field "${reqKey}" is not declared in properties`)
      }
    }
  }

  try {
    const ajv = createAjv()
    const validate = ajv.compile(schema)
    return { schema, validate }
  } catch (err) {
    throw new MCPJsonRpcError(
      -32602,
      `Invalid params: requestedSchema compilation failed (${err instanceof Error ? err.message : String(err)})`,
    )
  }
}

interface PendingElicitation {
  requestId: string
  tenantId: string
  sessionId: string
  toolCallId?: string
  serverId: string
  serverName: string
  message: string
  requestedSchema: Record<string, unknown>
  expiresAt: number
  validate: ValidateFunction
  emit: (event: McpElicitationWireEvent) => void
  resolve: (result: McpElicitationResult) => void
  cleanup: () => void
}

export interface McpGlobalElicitationRequestEvent {
  requestId: string
  serverId: string
  serverName: string
  sessionId: string
  toolCallId?: string
  message: string
  requestedSchema?: Record<string, unknown>
  expiresAt: number
}

export class McpElicitationBroker {
  private readonly pending = new Map<string, PendingElicitation>()
  private readonly globalRequestListeners = new Set<(event: McpGlobalElicitationRequestEvent) => void>()

  constructor(private readonly defaultTimeoutMs = DEFAULT_ELICITATION_TIMEOUT_MS) {}

  /** Register a read-only global listener for incoming MCP elicitation requests. */
  onGlobalRequest(listener: (event: McpGlobalElicitationRequestEvent) => void): () => void {
    this.globalRequestListeners.add(listener)
    return () => {
      this.globalRequestListeners.delete(listener)
    }
  }

  get pendingCount(): number {
    return this.pending.size
  }

  hasPending(requestId: string): boolean {
    return this.pending.has(requestId)
  }

  async request(input: McpElicitationRequestParams): Promise<McpElicitationResult> {
    const { serverId, serverName, params, ctx } = input
    if (!isPlainObject(params)) {
      throw new MCPJsonRpcError(-32602, 'Invalid params: elicitation/create params must be an object')
    }
    const message = typeof params.message === 'string' ? params.message.trim() : ''
    if (!message) {
      throw new MCPJsonRpcError(-32602, 'Invalid params: elicitation/create requires a non-empty message')
    }
    if (!('requestedSchema' in params)) {
      throw new MCPJsonRpcError(-32602, 'Invalid params: elicitation/create requires requestedSchema')
    }

    // Strict schema whitelist & ajv compilation BEFORE emitting any UI prompt.
    const { schema: requestedSchema, validate } = validateAndCompileElicitationSchema(params.requestedSchema)

    // Non-interactive contexts and subagents must degrade immediately without suspending.
    if (!ctx || !ctx.emitMcpElicitation || Boolean(ctx.parentSessionId)) {
      return { action: 'decline' }
    }

    if (ctx.signal?.aborted) {
      return { action: 'cancel' }
    }

    const requestId = randomUUID()
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs
    const expiresAt = Date.now() + Math.max(0, timeoutMs)
    const emit = ctx.emitMcpElicitation
    const toolCallId = ctx.currentToolCallId

    return new Promise<McpElicitationResult>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const onAbort = () => {
        settleCancelled()
      }

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        ctx.signal?.removeEventListener('abort', onAbort)
      }

      const settleCancelled = () => {
        if (settled) return
        settled = true
        this.pending.delete(requestId)
        cleanup()
        try {
          emit({
            phase: 'cancelled',
            requestId,
            sessionId: ctx.sessionId,
            ...(toolCallId ? { toolCallId } : {}),
            serverId,
            serverName,
            message,
            action: 'cancel',
          })
        } catch { /* best-effort notification */ }
        resolve({ action: 'cancel' })
      }

      const entry: PendingElicitation = {
        requestId,
        tenantId: ctx.tenantId,
        sessionId: ctx.sessionId,
        ...(toolCallId ? { toolCallId } : {}),
        serverId,
        serverName,
        message,
        requestedSchema,
        expiresAt,
        validate,
        emit,
        resolve: (result) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(result)
        },
        cleanup,
      }

      this.pending.set(requestId, entry)

      if (timeoutMs > 0) {
        timer = setTimeout(settleCancelled, timeoutMs)
        timer.unref?.()
      }

      if (ctx.signal) {
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        if (ctx.signal.aborted) {
          settleCancelled()
          return
        }
      }

      try {
        emit({
          phase: 'request',
          requestId,
          sessionId: ctx.sessionId,
          ...(toolCallId ? { toolCallId } : {}),
          serverId,
          serverName,
          message,
          requestedSchema,
          expiresAt,
        })
      } catch {
        // If emitting fails, decline safely so the server RPC does not hang.
        this.pending.delete(requestId)
        settled = true
        cleanup()
        resolve({ action: 'decline' })
        return
      }

      if (this.globalRequestListeners.size > 0) {
        const globalEvent: McpGlobalElicitationRequestEvent = {
          requestId,
          serverId,
          serverName,
          sessionId: ctx.sessionId,
          ...(toolCallId ? { toolCallId } : {}),
          message,
          ...(requestedSchema ? { requestedSchema } : {}),
          expiresAt,
        }
        for (const listener of [...this.globalRequestListeners]) {
          try {
            listener(globalEvent)
          } catch {
            // Never allow read-only observer errors to disrupt elicitation.
          }
        }
      }
    })
  }

  respond(
    requestId: string,
    actor: McpElicitationActor,
    input: McpElicitationRespondInput,
  ): McpElicitationRespondOutcome {
    const entry = this.pending.get(requestId)
    if (!entry) {
      return {
        ok: false,
        code: 40400,
        message: 'Elicitation request not found or already resolved',
      }
    }

    if (entry.tenantId !== actor.tenantId) {
      return {
        ok: false,
        code: 40300,
        message: 'Forbidden: elicitation request belongs to another tenant',
      }
    }

    if (actor.sessionId && entry.sessionId !== actor.sessionId) {
      return {
        ok: false,
        code: 40300,
        message: 'Forbidden: elicitation request belongs to another session',
      }
    }

    const action = input?.action
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
      return {
        ok: false,
        code: 40001,
        message: 'Invalid action: must be accept, decline, or cancel',
      }
    }

    if (action === 'accept') {
      if (input.content !== undefined && !isPlainObject(input.content)) {
        return {
          ok: false,
          code: 40001,
          message: 'Invalid content: must be a JSON object',
        }
      }
      const content = input.content ?? {}
      const valid = entry.validate(content)
      if (!valid) {
        const reason = (entry.validate.errors ?? [])
          .map(err => `${err.instancePath || '/'} ${err.message ?? 'invalid'}`.trim())
          .join('; ')
        // Do NOT consume requestId on validation failure so user can correct and resubmit.
        return {
          ok: false,
          code: 40001,
          message: `Elicitation content validation failed: ${reason || 'schema mismatch'}`,
        }
      }

      // Single-use consumption after validation succeeds.
      this.pending.delete(requestId)
      try {
        entry.emit({
          phase: 'resolved',
          requestId,
          sessionId: entry.sessionId,
          ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
          serverId: entry.serverId,
          serverName: entry.serverName,
          message: entry.message,
          action: 'accept',
        })
      } catch { /* best-effort */ }
      entry.resolve({ action: 'accept', content })
      return { ok: true, requestId, action: 'accept' }
    }

    // decline / cancel consume requestId immediately.
    this.pending.delete(requestId)
    try {
      entry.emit({
        phase: action === 'cancel' ? 'cancelled' : 'resolved',
        requestId,
        sessionId: entry.sessionId,
        ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
        serverId: entry.serverId,
        serverName: entry.serverName,
        message: entry.message,
        action,
      })
    } catch { /* best-effort */ }
    entry.resolve({ action })
    return { ok: true, requestId, action }
  }

  cancelSession(tenantId: string, sessionId: string): void {
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      if (entry.tenantId !== tenantId || entry.sessionId !== sessionId) continue
      this.pending.delete(requestId)
      try {
        entry.emit({
          phase: 'cancelled',
          requestId,
          sessionId: entry.sessionId,
          ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
          serverId: entry.serverId,
          serverName: entry.serverName,
          message: entry.message,
          action: 'cancel',
        })
      } catch { /* best-effort */ }
      entry.resolve({ action: 'cancel' })
    }
  }

  cancelAll(): void {
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      this.pending.delete(requestId)
      try {
        entry.emit({
          phase: 'cancelled',
          requestId,
          sessionId: entry.sessionId,
          ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
          serverId: entry.serverId,
          serverName: entry.serverName,
          message: entry.message,
          action: 'cancel',
        })
      } catch { /* best-effort */ }
      entry.resolve({ action: 'cancel' })
    }
  }
}

export const mcpElicitationBroker = new McpElicitationBroker()
