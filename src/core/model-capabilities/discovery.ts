import { usesAnthropicProtocol, usesNativeOllama, type ApiFormat } from '../llm-adapter/protocol.js'
import { resolveThinkingFamily } from '../llm-adapter/thinking-family.js'
import { modelKindOf } from '../model-kind.js'
import type { ModelCapabilities } from './index.js'

export type CatalogCapabilities = Pick<ModelCapabilities, 'vision' | 'thinking' | 'toolCalling' | 'contextWindow' | 'maxOutputTokens'>
type Route = { modelId: string; modelKind?: unknown; provider: string; baseUrl: string; apiFormat?: ApiFormat }
type Protocol = 'anthropic_messages' | 'chat_completions' | 'responses'
type Fields = Record<string, unknown>

export function catalogProtocol(route: Route): Protocol | undefined {
  if (modelKindOf(route) !== 'chat' || route.apiFormat === 'google' || usesNativeOllama(route.provider, route.baseUrl, route.apiFormat)
    || resolveThinkingFamily(route.modelId, route.provider, route.baseUrl) !== 'deepseek') return undefined
  if (usesAnthropicProtocol(route.provider, route.baseUrl, route.apiFormat)) return 'anthropic_messages'
  return route.apiFormat === 'openai-responses' ? 'responses' : 'chat_completions'
}

function fields(value: unknown): value is Fields {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function modalities(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string')
}

/** Only exact, unambiguous matches. Never import headers, prompts or arbitrary request parameters. */
export function parseCatalogCapabilities(body: unknown, modelId: string, protocol: Protocol): CatalogCapabilities | undefined {
  if (!fields(body) || !Array.isArray(body.data)) throw new Error('Invalid model catalog')
  const matches = body.data.filter((entry): entry is Fields => fields(entry) && entry.id === modelId)
  if (matches.length !== 1) return undefined
  const entry = matches[0]
  const protocols = entry.api_capabilities
  let specific: Fields = {}
  if (protocols != null) {
    if (!fields(protocols)) return undefined
    const selected = protocols[protocol] ?? protocols[`openai_${protocol}`]
    if (!fields(selected) || selected.supported === false) return undefined
    specific = selected
  }
  const output = specific.output_modalities ?? entry.output_modalities
  if (output != null && (!modalities(output) || !output.includes('text'))) return undefined
  const input = specific.input_modalities ?? entry.input_modalities
  const facts: CatalogCapabilities = {}
  if (modalities(input) && input.includes('text')) facts.vision = input.includes('image')
  const thinking = specific.thinking ?? entry.thinking
  const tools = specific.tool_calling ?? entry.tool_calling
  if (typeof thinking === 'boolean') facts.thinking = thinking
  if (typeof tools === 'boolean') facts.toolCalling = tools
  for (const [field, key] of [['context_window', 'contextWindow'], ['max_output_tokens', 'maxOutputTokens']] as const) {
    const limit = specific[field] ?? entry[field]
    if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) facts[key] = limit
  }
  return Object.keys(facts).length ? facts : undefined
}

function listingUrl(baseUrl: string, protocol: Protocol): URL {
  const url = new URL(baseUrl)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid catalog endpoint')
  // Only DeepSeek's own Messages endpoint uses the origin-level directory.
  // Dropping a compatible gateway's path can move the request to a different tenant.
  let prefix = url.pathname.replace(/\/+$/, '')
  if (protocol === 'anthropic_messages') {
    if (url.origin === 'https://api.deepseek.com' && /^\/anthropic(?:\/v1)?$/.test(prefix)) prefix = ''
    else if (!prefix.endsWith('/v1')) prefix += '/v1'
  } else if (protocol === 'chat_completions') {
    prefix = prefix.replace(/\/(?:chat\/completions|completions|models)$/, '')
  }
  url.pathname = `${prefix}/models`
  return url
}

const MAX_CATALOG_BYTES = 2 * 1024 * 1024

async function readListing(response: Response): Promise<unknown> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_CATALOG_BYTES) {
    await response.body?.cancel()
    throw new Error('Model catalog unavailable')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_CATALOG_BYTES) {
      await reader.cancel()
      throw new Error('Model catalog too large')
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Caller supplies only the selected connection's credentials, never environment fallbacks. */
export async function fetchCatalogCapabilities(route: Route, credentials: { apiKey: string; extraHeaders?: Record<string, string> }) {
  const protocol = catalogProtocol(route)
  if (!protocol) throw new Error('Unsupported model catalog')
  const headers = new Headers(credentials.extraHeaders)
  if (!credentials.apiKey && !Object.keys(credentials.extraHeaders ?? {}).length) throw new Error('Missing credentials')
  if (protocol === 'anthropic_messages') headers.set('anthropic-version', '2023-06-01')
  if (credentials.apiKey && !headers.has('x-access-token') && !headers.has('authorization') && !headers.has('x-api-key')) {
    if (protocol === 'anthropic_messages') headers.set('x-api-key', credentials.apiKey)
    else headers.set('authorization', `Bearer ${credentials.apiKey}`)
  }
  const response = await fetch(listingUrl(route.baseUrl, protocol), {
    method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(4000),
  })
  return parseCatalogCapabilities(await readListing(response), route.modelId, protocol)
}
