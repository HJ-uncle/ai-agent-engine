import OpenAI from 'openai'
import { checkedImageHostModel, checkedModelKind, ImageHostModelError, isMediaModelKind, modelKindOf, type ModelKind } from '../../../core/model-kind.js'
import { checkedMediaConfig, getDeclaredMediaCapabilities, MediaModelConfigError, probeMediaConnection, type MediaModelConfig } from '../../../core/media-models.js'
import { listModelVerifications, recordModelVerification, resetModelVerification, type ModelVerificationRecord } from '../../../storage/models/verification-state.js'
import { ImageGenerationError, ImageMetadataUnavailableError, probeImageConnection } from '../../../core/image-generation/client.js'
import { ImageRequestHeaderError, readImageHeaderPatch, resolveImageHeaders, type ImageHeaderPatch } from '../../../core/image-generation/request-headers.js'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { ModelIdentityConflictError, ModelsStore, type ModelConfig, type ModelForUse } from '../../../storage/sqlite/models.js'
import { ModelCredentialError, ModelCredentialMissingError } from '../../../utils/encryption.js'
import type { ModelCatalogEntry } from '../../../storage/models/credential-view.js'
import { success, fail } from '../response.js'
import { createConnectionTestAdapter } from '../../../core/llm-adapter/factory.js'
import { resolveCapabilities, type ModelCapabilities } from '../../../core/model-capabilities/index.js'
import { capabilityPatchFromInput, GATEWAY_CHAT_CAPABILITY_OVERRIDE_KEYS, mergeCapabilityOverrides, type CapabilityOverridePatch } from '../../../core/model-capabilities/overrides.js'
import { effectiveContextWindow, hasConfiguredContextWindow } from '../../../core/context-budget.js'
import { normalizeApiFormat, usesNativeOllama, type ApiFormat } from '../../../core/llm-adapter/protocol.js'
import { ModelGatewayStore, resolveModelGatewayCredential, type ModelGatewayModelPatch } from '../../../storage/models/model-gateways.js'
import { catalogCapabilitiesFor, listCatalogCapabilities, refreshCatalogCapabilities } from '../../../storage/models/capability-discovery.js'
import { catalogProtocol, type CatalogCapabilities } from '../../../core/model-capabilities/discovery.js'
import { ModelGatewayError } from '../../../core/model-gateways/contract.js'

type ApiFormatInput = ApiFormat | null | ''

function presentModel({ apiKey, extraHeaders, ...metadata }: ModelForUse, verification?: ModelVerificationRecord, discovered?: CatalogCapabilities) {
  return presentCatalogModel({ ...metadata, apiKeyHint: apiKey ? '...' + apiKey.slice(-4) : '',
    ...(extraHeaders ? { extraHeaderNames: Object.keys(extraHeaders).sort() } : {}) }, verification, discovered)
}

function presentCatalogModel({ apiKeyHint, ...model }: ModelCatalogEntry, verification?: ModelVerificationRecord, discovered?: CatalogCapabilities) {
  const resolvedCapabilities = resolveCapabilities({
    model: model.modelId, baseUrl: model.baseUrl, provider: model.provider, apiFormat: model.apiFormat,
    dbOverrides: model.capabilities, discovered,
  })
  const kind = modelKindOf(model)
  const declaredMediaCapabilities = getDeclaredMediaCapabilities(model)
  return {
    ...model,
    modelKind: kind,
    capabilityOverrides: model.capabilities ?? null,
    ...(catalogProtocol(model) ? { supportsCatalogDiscovery: true } : {}),
    ...(discovered ? { discoveredCapabilities: discovered } : {}),
    resolvedCapabilities,
    // Runtime policy is independent of a provider's true capability and must
    // never be persisted as a manual capability override by model editors.
    effectiveContextWindow: effectiveContextWindow(resolvedCapabilities.contextWindow, undefined, {
      modelWindowConfigured: hasConfiguredContextWindow(model.capabilities),
    }),
    // Read alias for existing chat consumers; never write resolved values back as overrides.
    capabilities: resolvedCapabilities,
    ...(declaredMediaCapabilities ? { declaredMediaCapabilities } : {}),
    verificationLevel: verification?.level ?? 'inferred',
    ...(verification?.verificationMethod ? { verificationMethod: verification.verificationMethod } : {}),
    ...(verification?.updatedAt ? { verifiedAt: verification.updatedAt } : {}),
    apiKey: apiKeyHint,
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'

function modelReadFailure(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof ModelCredentialError) {
    request.log.warn({ code: error.code }, 'Selected model credential is unavailable')
    return reply.code(503).send(fail(50301, error.message, { reason: error.code }))
  }
  request.log.error('Model configuration read failed')
  return reply.code(500).send(fail(50000, '模型配置读取失败，请稍后重试。'))
}

function modelWriteFailure(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof ModelGatewayError && error.code === 'MODEL_GATEWAY_UNSUPPORTED') return reply.code(400).send(fail(40001, error.message, { reason: error.code }))
  if (error instanceof ImageHostModelError || error instanceof ImageRequestHeaderError || error instanceof MediaModelConfigError) return reply.code(400).send(fail(40001, error.message))
  if (error instanceof ModelCredentialError) return modelReadFailure(error, request, reply)
  if (error instanceof ModelIdentityConflictError) {
    return reply.code(409).send(fail(40901, error.message, {
      reason: error.code,
      ...(error.existingModelId ? { existingModelId: error.existingModelId } : {}),
    }))
  }
  // Database errors may embed SQL arguments, including credentials. Keep the
  // request ID in server logs without returning or logging the raw exception.
  request.log.error('Model configuration write failed')
  return reply.code(500).send(fail(50000, '模型配置保存失败，请稍后重试。'))
}

function isValidEndpoint(url: string): boolean {
  try {
    const parsedUrl = new URL(url)
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') return false
    if (parsedUrl.username || parsedUrl.password || parsedUrl.hash) return false
    return true
  } catch {
    return false
  }
}

// Ensure the endpoint matches https://.../v1/chat/completions or valid custom endpoint format
function isValidChatCompletionsEndpoint(url: string): boolean {
  return isValidEndpoint(url)
}

// Helper to check admin role
function requireAdmin(authContext: any): boolean {
  if (process.env.AUTH_ENABLED === 'false' && (!authContext || authContext?.method === 'none')) return true
  // For demo/simplicity, if roles includes 'admin' or if it's not set but AUTH_ENABLED is false
  return authContext?.roles?.some((role: string) => role === 'admin' || role === 'tenant-admin') || false
}

export async function modelsRoutes(fastify: FastifyInstance) {
  const store = new ModelsStore()

  // 1. GET /api/v1/models/whitelist
  fastify.get('/api/v1/models/whitelist', async (request, reply) => {
    const whitelists = await store.getWhitelists()
    return reply.code(200).send(success(whitelists))
  })

  // 2. GET /api/v1/models
  fastify.get('/api/v1/models', async (request, reply) => {
    const tenantId = getTenantId(request)
    try {
      const [saved, gateways, verifications] = await Promise.all([
        store.getModelCatalog(tenantId),
        new ModelGatewayStore().getModels(tenantId),
        listModelVerifications(tenantId),
      ])
      const declarations = await listCatalogCapabilities([...saved, ...gateways])
      return reply.send(success([
        ...saved.map(m => presentCatalogModel(m, verifications.get(m.id), declarations.get(m.id))),
        ...gateways.map(m => presentModel(m, verifications.get(m.id), declarations.get(m.id))),
      ]))
    } catch (error) { return modelReadFailure(error, request, reply) }
  })

  // 3. POST /api/v1/models
  fastify.post<{ Body: { provider: string; modelId: string; modelKind?: ModelKind; imageHostModel?: string | null; mediaConfig?: MediaModelConfig | null; apiKey?: string; extraHeaders?: unknown; baseUrl: string; apiFormat?: ApiFormatInput; displayName?: string; version?: string; capabilities?: CapabilityOverridePatch | null; capabilityOverrides?: CapabilityOverridePatch | null; copyFromId?: string; discoverCapabilities?: boolean } }>(
    '/api/v1/models',
    async (request, reply) => {
      const authContext = (request as any).authContext
      if (!requireAdmin(authContext)) {
        return reply.code(403).send(fail(40300, 'Forbidden: Admin role required'))
      }
      const tenantId = getTenantId(request)
      const { provider, modelId, apiKey, baseUrl, displayName, version } = request.body
      let modelKind: ModelKind | undefined
      let mediaConfig: MediaModelConfig | null | undefined
      let capabilities: ModelCapabilities | null
      let apiFormat: ApiFormat
      try {
        apiFormat = normalizeApiFormat(request.body.apiFormat)
        modelKind = checkedModelKind(request.body.modelKind)
        checkedImageHostModel({ modelId, modelKind }, request.body.imageHostModel)
        mediaConfig = checkedMediaConfig({ modelId, modelKind, provider }, request.body.mediaConfig)
        capabilities = mergeCapabilityOverrides(null, capabilityPatchFromInput(request.body))
      } catch (error) {
        return reply.code(400).send(fail(40001, error instanceof Error ? error.message : 'Invalid capability overrides'))
      }

      // Validation
      if (!isValidChatCompletionsEndpoint(baseUrl)) {
        return reply.code(400).send(fail(40001, 'Invalid base URL. Use an http(s) URL without credentials or a fragment.'))
      }

      // Copying reuses the stored (encrypted) credential of an existing record.
      // The plaintext key never leaves the engine; the renderer only references it.
      let copySource: ModelForUse | null = null
      if (request.body.copyFromId !== undefined) {
        if (typeof request.body.copyFromId !== 'string' || !request.body.copyFromId.trim()) {
          return reply.code(400).send(fail(40001, 'copyFromId must be an existing model ID.'))
        }
        try {
          copySource = await store.getModelById(request.body.copyFromId, tenantId)
        } catch (error) { return modelReadFailure(error, request, reply) }
        if (!copySource) return reply.code(404).send(fail(40400, 'Model not found.'))
      }

      const sameEndpoint = (left: string, right: string) => left.trim().replace(/\/+$/, '') === right.trim().replace(/\/+$/, '')
      // A masked hint or an empty string is not a usable replacement credential.
      const suppliedKey = typeof apiKey === 'string' && apiKey.trim() && !apiKey.startsWith('...') ? apiKey : undefined
      const copiesCredential = Boolean(copySource) && sameEndpoint(baseUrl, copySource!.baseUrl)
      if (copySource && suppliedKey === undefined && !copiesCredential) {
        return reply.code(400).send(fail(40001, '复制模型时修改了服务地址，请重新填写 API Key。'))
      }
      // Stored headers belong to the source endpoint and image shape; copying
      // them elsewhere would send a credential to a different host.
      const copiesHeaders = copiesCredential
        && modelKindOf({ modelId, modelKind }) === modelKindOf(copySource!)
        && (request.body.imageHostModel ?? null) === (copySource!.imageHostModel ?? null)

      let extraHeaders: Record<string, string> | undefined
      try {
        const headerPatch = readImageHeaderPatch(request.body.extraHeaders, false)
        extraHeaders = headerPatch !== undefined
          ? resolveImageHeaders({ modelId, modelKind, imageHostModel: request.body.imageHostModel, baseUrl }, suppliedKey ?? '', headerPatch)
          : copiesHeaders ? copySource!.extraHeaders : undefined
      } catch (error) { return modelWriteFailure(error, request, reply) }

      const effectiveKey = suppliedKey ?? (copiesCredential ? copySource!.apiKey : undefined)
      if (suppliedKey !== undefined && suppliedKey.length < 16) {
        return reply.code(400).send(fail(40001, 'API key must be at least 16 characters long.'))
      }
      if (!effectiveKey && request.body.extraHeaders === undefined && !(copiesHeaders && Object.keys(extraHeaders ?? {}).length)) {
        return reply.code(400).send(fail(40001, 'API key must be at least 16 characters long.'))
      }

      try {
        const resolvedKind = modelKindOf({ modelId, modelKind })
        const newModel = await store.createModel({
          tenantId,
          provider,
          modelId,
          modelKind,
          imageHostModel: request.body.imageHostModel,
          mediaConfig,
          apiKey: effectiveKey ?? '',
          extraHeaders,
          baseUrl,
          apiFormat,
          displayName,
          // Saving a media connection makes it usable immediately, in the same write as its credentials.
          isEnabled: isMediaModelKind(resolvedKind),
          version,
          capabilities: capabilities ?? null,
        })
        const discovery = request.body.discoverCapabilities === true ? await refreshCatalogCapabilities(newModel) : undefined
        return reply.code(200).send(success(presentModel(newModel, undefined, discovery?.discoveredCapabilities)))
      } catch (error) {
        return modelWriteFailure(error, request, reply)
      }
    }
  )

  // 4. PUT /api/v1/models/:id
  fastify.put<{ Params: { id: string }, Body: { isEnabled?: boolean; modelKind?: ModelKind; imageHostModel?: string | null; mediaConfig?: MediaModelConfig | null; apiKey?: string | null; extraHeaders?: unknown; baseUrl?: string; apiFormat?: ApiFormatInput; displayName?: string; version?: string; capabilities?: CapabilityOverridePatch | null; capabilityOverrides?: CapabilityOverridePatch | null } }>(
    '/api/v1/models/:id',
    async (request, reply) => {
      const authContext = (request as any).authContext
      if (!requireAdmin(authContext)) {
        return reply.code(403).send(fail(40300, 'Forbidden: Admin role required'))
      }
      const tenantId = getTenantId(request)
      const { id } = request.params
      const data = request.body
      const gatewayStore = new ModelGatewayStore()
      let gatewayModel: ModelConfig | null = null
      try { gatewayModel = await gatewayStore.getModelById(id, tenantId) }
      catch (error) { return modelReadFailure(error, request, reply) }
      if (gatewayModel) {
        const allowedKeys = new Set(['displayName', 'capabilities', 'capabilityOverrides', 'imageHostModel', 'mediaConfig'])
        if (Object.keys(data).some(key => !allowedKeys.has(key))) {
          return reply.code(400).send(fail(40001, '网关模型仅支持更新模型自身参数（显示名称、对话能力与推理参数、图像调用模型及媒体默认参数）；地址和凭据由所属网关管理。', { reason: 'MODEL_GATEWAY_UNSUPPORTED' }))
        }
        const kind = modelKindOf(gatewayModel)
        const gatewayPatch: ModelGatewayModelPatch = {}
        if (data.displayName !== undefined) {
          if (typeof data.displayName !== 'string' || data.displayName.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(data.displayName)) {
            return reply.code(400).send(fail(40001, '显示名称须为 0–128 个字符，不能包含控制字符。'))
          }
          gatewayPatch.displayName = data.displayName
        }
        if (data.capabilities !== undefined || data.capabilityOverrides !== undefined) {
          if (kind !== 'chat') return reply.code(400).send(fail(40001, '只有 chat 模型可以设置能力与参数配置。', { reason: 'MODEL_GATEWAY_UNSUPPORTED' }))
          let patch: CapabilityOverridePatch | null | undefined
          try { patch = capabilityPatchFromInput(data) }
          catch (error) { return reply.code(400).send(fail(40001, error instanceof Error ? error.message : 'Invalid capability overrides', { reason: 'INVALID_CAPABILITY_OVERRIDES' })) }
          const patchKeys = patch ? Object.keys(patch) : []
          if (!patch || !patchKeys.length || patchKeys.some(key => !GATEWAY_CHAT_CAPABILITY_OVERRIDE_KEYS.has(key as keyof ModelCapabilities))) {
            return reply.code(400).send(fail(40001, '网关模型仅支持更新对话能力与推理参数（上下文窗口、最大输出、能力开关、默认温度、默认推理强度、可选推理档位与额外参数）；地址和凭据由所属网关管理。', { reason: 'MODEL_GATEWAY_UNSUPPORTED' }))
          }
          gatewayPatch.capabilities = patch
        }
        if (data.imageHostModel !== undefined) {
          if (kind !== 'image') return reply.code(400).send(fail(40001, '只有 image 模型可以设置调用模型。', { reason: 'MODEL_GATEWAY_UNSUPPORTED' }))
          try { gatewayPatch.imageHostModel = checkedImageHostModel(gatewayModel, data.imageHostModel) ?? null }
          catch (error) { return modelWriteFailure(error, request, reply) }
        }
        if (data.mediaConfig !== undefined) {
          if (kind === 'chat') return reply.code(400).send(fail(40001, '只有图像、视频或音频模型可以设置媒体默认参数。', { reason: 'MODEL_GATEWAY_UNSUPPORTED' }))
          try { gatewayPatch.mediaConfig = data.mediaConfig === null ? null : (checkedMediaConfig(gatewayModel, data.mediaConfig) ?? null) }
          catch (error) { return modelWriteFailure(error, request, reply) }
        }
        if (!Object.keys(gatewayPatch).length) {
          return reply.code(400).send(fail(40001, '未提供可更新的网关模型参数。', { reason: 'MODEL_GATEWAY_UNSUPPORTED' }))
        }
        try {
          const updated = await gatewayStore.updateModel(id, tenantId, gatewayPatch)
          if (gatewayPatch.mediaConfig !== undefined || gatewayPatch.imageHostModel !== undefined) {
            await resetModelVerification(tenantId, id)
          }
          const verifications = await listModelVerifications(tenantId)
          return reply.code(200).send(success(presentModel(updated!, verifications.get(updated!.id), await catalogCapabilitiesFor(updated))))
        } catch (error) { return modelWriteFailure(error, request, reply) }
      }
      let modelKind: ModelKind | undefined
      try {
        modelKind = checkedModelKind(data.modelKind)
        capabilityPatchFromInput(data)
        normalizeApiFormat(data.apiFormat)
      } catch (error) {
        return reply.code(400).send(fail(40001, error instanceof Error ? error.message : 'Invalid capability overrides'))
      }

      if (data.baseUrl && !isValidChatCompletionsEndpoint(data.baseUrl)) {
        return reply.code(400).send(fail(40001, 'Invalid base URL.'))
      }
      if (data.apiKey != null && (typeof data.apiKey !== 'string' || data.apiKey && data.apiKey.length < 16 && !data.apiKey.startsWith('...'))) {
        return reply.code(400).send(fail(40001, 'API key must be at least 16 characters long.'))
      }

      try {
        const updateData = { ...data, modelKind, extraHeaders: readImageHeaderPatch(data.extraHeaders, true) }
        if (updateData.apiKey?.startsWith('...')) delete updateData.apiKey
        const updated = await store.updateModel(id, tenantId, updateData)
        if (!updated) {
          return reply.code(404).send(fail(40400, 'Model not found.'))
        }
        if (
          data.baseUrl !== undefined ||
          data.apiKey !== undefined ||
          data.extraHeaders !== undefined ||
          data.mediaConfig !== undefined ||
          data.imageHostModel !== undefined ||
          data.modelKind !== undefined
        ) {
          await resetModelVerification(tenantId, id)
        }
        const verifications = await listModelVerifications(tenantId)
        return reply.code(200).send(success(presentModel(updated, verifications.get(updated.id), await catalogCapabilitiesFor(updated))))
      } catch (error) {
        return modelWriteFailure(error, request, reply)
      }
    }
  )

  // 5. DELETE /api/v1/models/:id
  fastify.delete<{ Params: { id: string } }>(
    '/api/v1/models/:id',
    async (request, reply) => {
      const authContext = (request as any).authContext
      if (!requireAdmin(authContext)) {
        return reply.code(403).send(fail(40300, 'Forbidden: Admin role required'))
      }
      const tenantId = getTenantId(request)
    const { id } = request.params
    await store.deleteModel(id, tenantId)
    await resetModelVerification(tenantId, id)
    return reply.code(200).send(success({ id }))
  })

  // 6. POST /api/v1/models/{id}/test
  fastify.post<{ Params: { id: string }, Body?: { provider?: string, modelId?: string, modelKind?: ModelKind, imageHostModel?: string | null, mediaConfig?: MediaModelConfig | null, apiKey?: string | null, extraHeaders?: unknown, baseUrl?: string, apiFormat?: ApiFormatInput } }>('/api/v1/models/:id/test', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { id } = request.params
    const suppliedKey = request.body?.apiKey
    if (suppliedKey != null && typeof suppliedKey !== 'string') return reply.code(400).send(fail(40001, 'API Key 格式无效。'))
    const candidate = suppliedKey?.trim()
    const replacementKey = suppliedKey === null ? '' : candidate && !candidate.startsWith('...') ? candidate : undefined
    let headerPatch: ImageHeaderPatch | undefined
    try { headerPatch = id === 'new' ? readImageHeaderPatch(request.body?.extraHeaders, false) : readImageHeaderPatch(request.body?.extraHeaders, true) }
    catch (error) { return modelWriteFailure(error, request, reply) }
    let model: ModelForUse | null = null
    try {
      if (id !== 'new') model = await store.getModelById(id, tenantId, replacementKey)
    } catch (error) { return modelReadFailure(error, request, reply) }
    const gatewayStore = new ModelGatewayStore()
    let gatewayModel: ModelConfig | null = null
    if (!model) {
      try { gatewayModel = await gatewayStore.getModelById(id, tenantId) }
      catch (error) { return modelReadFailure(error, request, reply) }
      if (!gatewayModel && id !== 'new') return reply.code(404).send(fail(40400, 'Model not found.'))
      if (gatewayModel && Object.keys(request.body ?? {}).some(key => ['provider', 'modelId', 'modelKind', 'imageHostModel', 'mediaConfig', 'apiKey', 'extraHeaders', 'baseUrl', 'apiFormat'].includes(key))) {
        return reply.code(400).send(fail(40001, '网关模型的连接配置由所属网关统一管理，不能在模型测试中覆盖。'))
      }
    }

    let gatewayCredential: Awaited<ReturnType<typeof resolveModelGatewayCredential>> | undefined
    try { if (gatewayModel) gatewayCredential = await resolveModelGatewayCredential(gatewayStore.store, gatewayModel) }
    catch (error) { return modelReadFailure(error, request, reply) }
    const apiKey = gatewayModel ? gatewayCredential?.apiKey : replacementKey ?? model?.apiKey
    const baseUrl = gatewayModel?.baseUrl || request.body?.baseUrl || model?.baseUrl || ''
    const provider = gatewayModel?.provider || request.body?.provider || model?.provider || 'openai' // default to openai adapter for custom testing
    const modelId = gatewayModel?.modelId || request.body?.modelId || model?.modelId || 'test'
    let modelKind: ModelKind
    let imageHostModel: string | null | undefined
    let mediaConfig: MediaModelConfig | null | undefined
    let apiFormat: ApiFormat
    try {
      modelKind = modelKindOf({ modelId, modelKind: gatewayModel?.modelKind ?? checkedModelKind(request.body?.modelKind) ?? model?.modelKind })
      imageHostModel = checkedImageHostModel({ modelId, modelKind }, gatewayModel ? gatewayModel.imageHostModel : request.body?.imageHostModel !== undefined ? request.body.imageHostModel : modelKind === 'image' ? model?.imageHostModel : undefined)
      const rawMediaConfig = request.body?.mediaConfig !== undefined
        ? request.body.mediaConfig
        : model && modelKindOf(model) === modelKind ? model.mediaConfig : undefined
      mediaConfig = modelKind === 'chat' ? undefined : checkedMediaConfig({ modelId, modelKind, provider }, rawMediaConfig)
      apiFormat = normalizeApiFormat(gatewayModel?.apiFormat ?? (request.body?.apiFormat !== undefined ? request.body.apiFormat : model?.apiFormat))
    } catch (error) {
      return reply.code(400).send(fail(40001, error instanceof Error ? error.message : 'Invalid API format'))
    }

    // Temporary test overrides must satisfy the same trust boundary as persisted endpoints.
    if (!isValidChatCompletionsEndpoint(baseUrl)) {
      return reply.code(400).send(fail(40001, 'Invalid base URL. Use an http(s) URL without credentials or a fragment.'))
    }
    if (model && replacementKey === undefined && Boolean(model.apiKey) && request.body?.baseUrl) {
      const storedUrl = model.baseUrl?.trim().replace(/\/+$/, '') ?? ''
      const requestedUrl = request.body.baseUrl.trim().replace(/\/+$/, '')
      if (storedUrl !== requestedUrl) {
        return reply.code(400).send(fail(40001, '修改服务地址测试连接时，请重新提供 API Key，不能将已保存凭据发送到新的地址。'))
      }
    }

    let extraHeaders = gatewayCredential?.extraHeaders
    if (!gatewayModel && (headerPatch !== undefined || model?.extraHeaders || suppliedKey === null)) {
      try {
        extraHeaders = resolveImageHeaders({ modelId, modelKind, imageHostModel, baseUrl }, apiKey ?? '', headerPatch,
          model ? { target: model, headers: model.extraHeaders, reusesKey: replacementKey === undefined && Boolean(apiKey) } : undefined)
      } catch (error) { return modelWriteFailure(error, request, reply) }
    }
    if (model && !apiKey && !Object.keys(extraHeaders ?? {}).length && !usesNativeOllama(provider, baseUrl, apiFormat)) {
      return modelReadFailure(new ModelCredentialMissingError(), request, reply)
    }

    // Use a short timeout for test
    const isTestingSavedRecordUnchanged =
      id !== 'new' &&
      !request.body?.baseUrl &&
      !request.body?.modelId &&
      replacementKey === undefined
    try {
      const start = Date.now()
      if (modelKind === 'image') {
        await probeImageConnection({ model: modelId, imageHostModel, apiKey, baseUrl, apiFormat, extraHeaders })
        if (isTestingSavedRecordUnchanged) {
          await recordModelVerification(tenantId, id, 'connection_verified', 'image-metadata')
        }
        return reply.code(200).send(success({ latency: Date.now() - start, success: true, verification: 'image-metadata' }))
      }
      if (modelKind === 'video' || modelKind === 'audio') {
        const probe = await probeMediaConnection({ modelKind, modelId, provider, baseUrl, apiKey, mediaConfig })
        if (probe.success && isTestingSavedRecordUnchanged) {
          await recordModelVerification(tenantId, id, 'connection_verified', probe.verification)
        }
        return reply.code(200).send(success(probe))
      }
      const adapter = createConnectionTestAdapter({
        provider,
        model: modelId,
        apiKey,
        baseUrl,
        apiFormat,
        extraHeaders,
      })
      const CONNECTION_TEST_TIMEOUT_MS = 90_000
      const abort = new AbortController()
      let timedOut = false
      const timeout = setTimeout(() => {
        timedOut = true
        abort.abort(new Error(`模型连接测试超时（${CONNECTION_TEST_TIMEOUT_MS / 1000}s），请检查上游响应速度或稍后重试。`))
      }, CONNECTION_TEST_TIMEOUT_MS)
      const onAbort = () => abort.abort()
      const onClose = () => { if (!reply.raw.writableEnded) abort.abort() }
      request.raw.once('aborted', onAbort)
      reply.raw.once('close', onClose)
      try {
        let content = ''
        let thinkingSupported = false
        let completed = false
        const savedCaps = gatewayModel?.capabilities ?? model?.capabilities
        // Do not clamp maxTokens to a tiny budget: reasoning models bill thinking
        // tokens against max_output_tokens and otherwise truncate before visible text.
        for await (const chunk of adapter.stream([{ role: 'user', content: 'Say "hello" and nothing else.' }], {
          model: modelId,
          thinkingEnabled: false,
          signal: abort.signal,
          ...(savedCaps?.maxOutputTokens !== undefined ? { maxTokens: savedCaps.maxOutputTokens, unboundedOutput: false } : {}),
          ...(savedCaps?.defaultTemperature !== undefined ? { temperature: savedCaps.defaultTemperature } : {}),
          ...(savedCaps?.streamUsage === false ? { includeStreamUsage: false } : {}),
          ...(savedCaps?.extraParams ? { extraParams: savedCaps.extraParams } : {}),
        })) {
          content += chunk.content ?? ''
          thinkingSupported ||= Boolean(chunk.reasoningContent?.trim())
          if (chunk.done && chunk.finishReason !== 'stop') {
            throw new Error(chunk.finishReason === 'length' ? '模型流式回复被截断，无法确认连接可用。' : '模型流式回复未正常结束。')
          }
          // A terminal event is not an early-exit signal: later transport errors
          // must still make the connection check fail after text has arrived.
          if (chunk.done) completed = true
        }
        if (!completed) throw new Error('模型流式响应未收到正常结束事件。')
        if (!content.trim()) throw new Error('模型流式响应没有有效文本，无法确认连接可用。')

        const latency = Date.now() - start
        if (isTestingSavedRecordUnchanged) {
          await recordModelVerification(tenantId, id, 'live_tested', 'chat-stream')
        }
        return reply.code(200).send(success({ latency, thinkingSupported, success: true }))
      } catch (streamErr) {
        if (timedOut) {
          throw new Error(`模型连接测试超时（${CONNECTION_TEST_TIMEOUT_MS / 1000}s），请检查上游响应速度或稍后重试。`)
        }
        throw streamErr
      } finally {
        clearTimeout(timeout)
        request.raw.off('aborted', onAbort)
        reply.raw.off('close', onClose)
      }
    } catch (err: any) {
      if (err instanceof ImageMetadataUnavailableError) return reply.code(200).send(success({ success: false, verification: 'unverified', error: err.message }))
      if (modelKind === 'image') {
        request.log.warn('Image model connection check failed')
        return reply.code(200).send(success({ success: false, error: err instanceof ImageGenerationError ? err.message : '无法查询图像模型，请检查地址、权限和请求头。' }))
      }
      return reply.code(200).send(success({
        success: false,
        error: err instanceof OpenAI.APIConnectionError && err.cause instanceof Error
          ? `无法连接模型服务：${err.cause.message}`
          : err.message
      }))
    }
  })

  // Refresh is a privileged operation on one stored connection. No caller-supplied URL or credential.
  fastify.post<{ Params: { id: string } }>('/api/v1/models/:id/discover-capabilities', async (request, reply) => {
    if (!requireAdmin((request as any).authContext)) return reply.code(403).send(fail(40300, 'Forbidden: Admin role required'))
    if (request.body != null && Object.keys(request.body).length) return reply.code(400).send(fail(40001, '请先保存连接配置再刷新模型能力。'))
    const tenantId = getTenantId(request)
    const { id } = request.params
    try {
      const gateways = new ModelGatewayStore()
      const gateway = await gateways.getModelById(id, tenantId)
      const model = gateway ?? await store.getModelById(id, tenantId)
      if (!model) return reply.code(404).send(fail(40400, 'Model not found.'))
      if (!catalogProtocol(model)) return reply.code(400).send(fail(40001, '当前连接不支持读取模型目录。'))
      const credentials = gateway ? await resolveModelGatewayCredential(gateways.store, gateway) : model
      return reply.send(success(await refreshCatalogCapabilities(model, credentials)))
    } catch (error) { return modelReadFailure(error, request, reply) }
  })

  // 7. POST /api/v1/models/detect-capabilities
  // 基于内置规则推断模型能力（用于"添加模型"对话框预填）
  fastify.post<{ Body: { provider?: string; modelId: string; baseUrl?: string; apiFormat?: ApiFormatInput } }>(
    '/api/v1/models/detect-capabilities',
    async (request, reply) => {
      const { provider, modelId, baseUrl } = request.body
      if (!modelId) return reply.code(400).send(fail(40001, 'modelId is required'))
      let apiFormat: ApiFormat
      try {
        apiFormat = normalizeApiFormat(request.body.apiFormat)
      } catch (error) {
        return reply.code(400).send(fail(40001, error instanceof Error ? error.message : 'Invalid API format'))
      }
      const caps = resolveCapabilities({ model: modelId, baseUrl, provider, apiFormat })
      return reply.code(200).send(success(caps))
    }
  )

  // 8. GET /api/v1/models/capability-defs
  // 能力元数据（key/label/desc/icon）—— 供前端渲染开关 UI
  fastify.get('/api/v1/models/capability-defs', async (_req, reply) => {
    return reply.code(200).send(success(CAPABILITY_DEFS))
  })
}

/** 能力元数据：前端渲染开关时使用 */
const CAPABILITY_DEFS: Array<{
  key: keyof ModelCapabilities
  label: string
  description: string
  icon: string
  group: 'multimodal' | 'reasoning' | 'protocol' | 'optimization'
}> = [
  { key: 'vision',        label: '图像理解',     description: '支持 image_url 多模态输入（图片）', icon: '🖼️', group: 'multimodal' },
  { key: 'video',         label: '视频理解',     description: '支持视频帧序列输入',                icon: '🎬', group: 'multimodal' },
  { key: 'audio',         label: '音频理解',     description: '支持音频文件输入',                  icon: '🎙️', group: 'multimodal' },
  { key: 'thinking',      label: '推理模式',     description: '支持 reasoning_content 推理内容输出', icon: '🧠', group: 'reasoning' },
  { key: 'toolCalling',   label: '工具调用',     description: '支持 Function Calling / Tool Use', icon: '🔧', group: 'protocol' },
  { key: 'parallelTools', label: '并行工具',     description: '单次响应内并行调用多个工具',        icon: '⚡', group: 'protocol' },
  { key: 'jsonMode',      label: 'JSON 输出',    description: '支持 response_format=json_object', icon: '📦', group: 'protocol' },
  { key: 'search',        label: '联网搜索',     description: '内置 enable_search 网络搜索能力',  icon: '🌐', group: 'protocol' },
  { key: 'caching',       label: 'KV Cache',     description: '支持 prompt 缓存命中（计费折扣）', icon: '💾', group: 'optimization' },
  { key: 'streamUsage',   label: '流式 Usage',   description: 'stream 时附带 usage 字段',         icon: '📊', group: 'optimization' },
  { key: 'prefix',        label: '前缀续写',     description: '支持 assistant prefix 续写补全',   icon: '✍️', group: 'protocol' },
]
