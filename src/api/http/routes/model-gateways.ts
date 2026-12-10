import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import {
  ModelGatewayError,
  isImagesOnlyGateway,
  parseModelGatewayDocument,
  validateGatewaySecrets,
  type ModelGatewaySecrets,
} from '../../../core/model-gateways/contract.js'
import { ModelGatewayStore, presentGatewayModel, type ModelGatewayImportEntry } from '../../../storage/models/model-gateways.js'
import { ModelCredentialDecryptionError } from '../../../utils/encryption.js'
import { fail, success } from '../response.js'

function requireAdmin(authContext: any): boolean {
  if (process.env.AUTH_ENABLED === 'false' && (!authContext || authContext.method === 'none')) return true
  return authContext?.roles?.some((role: string) => role === 'admin' || role === 'tenant-admin') || false
}

function gatewayFailure(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof ModelGatewayError) {
    const status = error.code === 'MODEL_GATEWAY_KEY_CONFLICT' ? 409 : error.code === 'MODEL_GATEWAY_NOT_FOUND' ? 404 : 400
    return reply.code(status).send(fail(status === 409 ? 40902 : status === 404 ? 40400 : 40001, error.message, { reason: error.code }))
  }
  if (error instanceof ModelCredentialDecryptionError) return reply.code(503).send(fail(50301, error.message, { reason: error.code }))
  // Storage exceptions can contain ciphertext or SQL arguments. Never serialize them.
  request.log.error('Model gateway storage operation failed')
  return reply.code(500).send(fail(50000, '模型网关存储失败，请稍后重试。'))
}

function selectedModels(value: unknown, entries: ModelGatewayImportEntry[]): void {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'models 必须是按网关 key 分组的模型 ID 数组。', 'models')
  for (const [key, selection] of Object.entries(value)) {
    const entry = entries.find(item => item.gateway.key === key)
    if (!entry || !Array.isArray(selection) || selection.some(id => typeof id !== 'string')) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '模型选择必须对应导入文件中的网关，且只包含字符串模型 ID。', `models.${key}`)
    const available = new Set(entry.gateway.models.map(model => model.modelId))
    if (new Set(selection).size !== selection.length || selection.some(id => !available.has(id))) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '模型选择重复或不在对应网关的导入文件中。', `models.${key}`)
    entry.modelIds = selection
  }
}

function credentials(value: unknown, entries: ModelGatewayImportEntry[]): void {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'credentials 必须是按网关 key 分组的凭据对象。', 'credentials')
  for (const [key, secret] of Object.entries(value)) {
    const entry = entries.find(item => item.gateway.key === key)
    if (!entry || !secret || typeof secret !== 'object' || Array.isArray(secret)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '凭据必须对应导入文件中的网关。', `credentials.${key}`)
    entry.secrets = validateGatewaySecrets(entry.gateway, secret as ModelGatewaySecrets)
  }
}

function privateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (ip.startsWith('::ffff:')) return privateAddress(ip.slice(7))
  if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || /^fe[89ab]/.test(ip)) return true
  if (isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || a === 127 || a === 0 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127
}

async function assertTrustedPlaintext(gateways: Array<{ baseUrl: string; allowInsecureHttp?: boolean }>, request: FastifyRequest): Promise<void> {
  const plain = gateways.filter(gateway => new URL(gateway.baseUrl).protocol === 'http:')
  if (!plain.length) return
  const engineAddress = process.env.AETHER_ENGINE_HOST ?? '127.0.0.1'
  const trusted = process.env.AETHER_DESKTOP_OWNED === '1' && privateAddress(engineAddress) && (!request.ip || privateAddress(request.ip))
  if (!trusted) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '明文网关只允许由可信本机引擎导入；远端引擎必须使用 HTTPS。', 'gateways.baseUrl')
  for (const gateway of plain) {
    if (!gateway.allowInsecureHttp) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '明文内网网关必须显式设置 allowInsecureHttp: true。', 'gateways.allowInsecureHttp')
    const url = new URL(gateway.baseUrl)
    const addresses = isIP(url.hostname) ? [{ address: url.hostname }]
      : await lookup(url.hostname, { all: true, verbatim: true }).catch(() => [])
    if (!addresses.length) {
      throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '无法解析网关域名。请核对网关地址，连接内网或 VPN 后重试。')
    }
    if (addresses.some(item => !privateAddress(item.address))) {
      throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '明文连接只允许回环或私有网络地址，不能使用公网 HTTP。', 'gateways.baseUrl')
    }
  }
}

export async function modelGatewayRoutes(fastify: FastifyInstance) {
  const store = new ModelGatewayStore()

  fastify.get('/api/v1/model-gateways/capabilities', async (_request, reply) => {
    return reply.send(success({
      supported: true,
      formats: ['openai-responses'],
      standaloneImageGeneration: true,
      responsesImageGeneration: true,
      delegatedImageGeneration: true,
      delegatedVideoGeneration: true,
      delegatedAudioGeneration: true,
      delegatedAudioTranscription: true,
      delegatedAudioMusicGeneration: true,
      imageReferenceEditing: true,
      imageEditBase: true,
      imageRequestHeaders: true,
      multimodalCatalog: true,
      mediaJobs: true,
      mediaAssetsStream: true,
      mediaGraph: true,
      mediaExport: true,
    }))
  })

  fastify.get('/api/v1/model-gateways/models', async (request, reply) => {
    try {
      const tenantId = (request as any).authContext?.tenantId ?? 'default'
      const models = await store.getModels(tenantId)
      return reply.send(success(models.map(presentGatewayModel)))
    } catch (error) { return gatewayFailure(error, request, reply) }
  })

  fastify.post('/api/v1/model-gateways/import', async (request, reply) => {
    if (!requireAdmin((request as any).authContext)) return reply.code(403).send(fail(40300, 'Forbidden: Admin role required'))
    try {
      if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '请求体必须是对象。')
      const body = request.body as { document?: unknown; credentials?: unknown; models?: unknown; replaceCredentials?: unknown }
      const document = parseModelGatewayDocument(body.document)
      await assertTrustedPlaintext(document.gateways, request)
      const entries: ModelGatewayImportEntry[] = document.gateways.map(gateway => ({ gateway }))
      if (body.replaceCredentials !== undefined) {
        if (!body.replaceCredentials || typeof body.replaceCredentials !== 'object' || Array.isArray(body.replaceCredentials)) {
          throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'replaceCredentials 必须是按网关 key 分组的布尔值。', 'replaceCredentials')
        }
        for (const [key, replace] of Object.entries(body.replaceCredentials)) {
          const entry = entries.find(item => item.gateway.key === key)
          if (!entry || replace !== true) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '替换凭据必须明确指定对应网关，并设为 true。', `replaceCredentials.${key}`)
          entry.replaceCredentials = true
        }
      }
      if (document.gateways.some(gateway => gateway.apiFormat !== 'openai-responses' && !isImagesOnlyGateway(gateway))) {
        throw new ModelGatewayError('MODEL_GATEWAY_UNSUPPORTED', '仅支持 Responses 网关及只包含 Images API 图像模型的网关。', 'gateways.apiFormat')
      }
      credentials(body.credentials, entries)
      selectedModels(body.models, entries)
      const tenantId = (request as any).authContext?.tenantId ?? 'default'
      const result = await store.importGateways(tenantId, entries)
      return reply.send(success({
        gateways: result.gateways.map(summary => ({ ...summary, key: summary.gatewayKey })),
        models: result.models.map(presentGatewayModel),
      }))
    } catch (error) { return gatewayFailure(error, request, reply) }
  })
}
