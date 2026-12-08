import type { AgentContext, Tool, ToolResult } from '../agent-context/types.js'
import type { ChatAttachmentInput } from '../attachment-input.js'
import type { WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import { modelKindOf, type ImageEditBase } from '../model-kind.js'
import type { ImageMediaConfig } from '../media-models.js'
import { ModelCredentialError } from '../../utils/encryption.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../storage/models/model-gateways.js'
import { ModelsStore } from '../../storage/sqlite/models.js'
import { executeImageBatch } from './turn.js'
import { delegatedPlan } from './batch-plan.js'
import { imageDeliveryReceipt } from './interrupted-answer.js'
import { ImageGenerationError, MAX_IMAGE_REFERENCES, type ImageConnection } from './client.js'
import { isSupportedImageAttachment } from './references.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { throwIfAborted } from '../utils/abort.js'

const trusted = new WeakSet<Tool>()
export const isDelegatedImageTool = (tool: Tool): boolean => trusted.has(tool)

/** A reference is a tenant-owned connection ID, never a model slug, default model, or credentials from the main request. */
export async function resolveDelegatedImageConnection(
  tenantId: string,
  ref: string
): Promise<ImageConnection | undefined> {
  const gateways = new ModelGatewayStore()
  try {
    const gateway = await gateways.getModelById(ref, tenantId)
    const manual = gateway ? null : await new ModelsStore().getModelById(ref, tenantId)
    const model = gateway ?? manual
    if (!model || model.id !== ref || !model.isEnabled || modelKindOf(model) !== 'image') return undefined
    const credential = gateway
      ? await resolveModelGatewayCredential(gateways.store, gateway)
      : { apiKey: model.apiKey, extraHeaders: manual?.extraHeaders }
    if (!credential.apiKey && !Object.keys(credential.extraHeaders ?? {}).length) return undefined
    return {
      model: model.modelId,
      ...(model.displayName?.trim() ? { displayName: model.displayName.trim() } : {}),
      baseUrl: model.baseUrl,
      imageHostModel: model.imageHostModel,
      apiFormat: model.apiFormat,
      mediaConfig: (model.mediaConfig ?? undefined) as ImageMediaConfig | undefined,
      ...credential
    }
  } catch (err) {
    if (err instanceof ModelCredentialError) return undefined
    throw err
  }
}

const fail = (output: string): ToolResult => ({ success: false, output, metadata: { code: 'IMAGE_GENERATION_FAILED' } })
const MAX_INLINE_PATHS = 16
const MAX_INLINE_ERRORS = 8
function summarizeBatchPaths(paths: readonly string[]) {
  if (paths.length <= MAX_INLINE_PATHS) {
    return {
      ...(paths.length === 1 ? { path: paths[0] } : {}),
      paths
    }
  }
  const head = paths.slice(0, 6)
  const tail = paths.slice(-4)
  return {
    savedCount: paths.length,
    paths: [...head, ...tail],
    omittedPaths: paths.length - head.length - tail.length
  }
}
function summarizeBatchErrors(errors: readonly string[]) {
  if (!errors.length) return {}
  if (errors.length <= MAX_INLINE_ERRORS) return { errors }
  return {
    errorCount: errors.length,
    errors: [...errors.slice(0, MAX_INLINE_ERRORS), `其余 ${errors.length - MAX_INLINE_ERRORS} 帧未完成。`]
  }
}
export function createDelegatedImageTool(
  tenantId: string,
  ref: string,
  connection: ImageConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments: readonly ChatAttachmentInput[] = [],
  imageEditBase?: ImageEditBase
): Tool {
  const tool: Tool = {
    name: 'generate_image',
    displayName: '生成或编辑图片',
    executionMode: 'serial',
    description:
      '用户要求生成、修改或合成图片时调用。用户未指定张数或分镜范围时，默认只生成 1 张（用 prompt）。用户明确指定张数，或要求按剧情/分镜表生成全部或连续多帧时，将要生成的画面按顺序放入 frames 连续执行，没有 3 张上限；不要在未完成时停下要求用户再次点击或拆成多条消息（超长分镜如上百帧可一次放入 frames，也可在当前轮按顺序分批连续调用 generate_image 直到全部完成）。连贯动作从第二帧开始设 useLastImage:true，逐帧以上一张实际成品为底图；独立图省略。首帧只有用户要延续会话上一张图时才设 useLastImage:true；已附底图无需设置。省略 referencePaths 时默认附带本轮上传的图片附件；若跨轮次或连续多帧需要持续固定绑定工作区内的角色三视图/设定图/历史生成原图，请在 referencePaths 中传入对应工作区路径（单帧最多 4 张，可与 useLastImage:true 联用；若用户本轮已固定底图则底图自动保留在首位）。只讨论或写提示词不调用。结果已登记，不要重复购买。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: 32000,
          description: '单张图片的完整画面描述。与 frames 二选一。'
        },
        useLastImage: { type: 'boolean', description: '单张模式：以上一张实际生成的原图作为底图。' },
        referencePaths: {
          type: 'array',
          maxItems: MAX_IMAGE_REFERENCES,
          description: '单张模式可选：按顺序绑定当前工作区内的本地原图路径（如三视图或历史生成图，最多 4 张 PNG/JPEG/WebP）。省略时默认使用本轮图片附件。',
          items: { type: 'string', minLength: 1, maxLength: 4096 }
        },
        frames: {
          type: 'array',
          minItems: 1,
          description: '同一批各帧的供应商提示词，按画面顺序排列（不限 3 张）。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', minLength: 1, maxLength: 32000 },
              useLastImage: { type: 'boolean', description: '引用紧邻上一张生成结果，连贯动作后续帧为 true。' },
              referencePaths: {
                type: 'array',
                maxItems: MAX_IMAGE_REFERENCES,
                description: '本帧可选：按顺序绑定当前工作区内的本地原图路径（如角色三视图，最多 4 张，可与 useLastImage:true 联用）。',
                items: { type: 'string', minLength: 1, maxLength: 4096 }
              }
            }
          }
        },
        onlyRequestedDeliverable: {
          type: 'boolean',
          description: '本轮只需要这些图时设 true；还有正文或其他任务时省略。'
        }
      }
    },
    async execute(input: unknown, ctx: AgentContext) {
      let parsed: ReturnType<typeof delegatedPlan>
      try {
        parsed = delegatedPlan(input)
      } catch (error) {
        return fail(error instanceof Error ? error.message : '请提供画面描述。')
      }
      if (
        ctx.tenantId !== tenantId ||
        !ctx.executionOwner ||
        ctx.parentSessionId ||
        !ctx.rootRunId ||
        !ctx.assistantMessageId
      )
        return fail('没有可交付图片的主会话。')
      try {
        throwIfAborted(ctx.signal)
        assertOwnedDispatch(ctx.executionOwner)
        if (!ctx.currentToolCallId) return fail('缺少可核对的本轮出图请求编号，未发送出图请求。')
        const verify = async () => {
          const latest = await resolveDelegatedImageConnection(tenantId, ref)
          if (
            !latest ||
            latest.model !== connection.model ||
            latest.baseUrl !== connection.baseUrl ||
            latest.imageHostModel !== connection.imageHostModel ||
            latest.apiFormat !== connection.apiFormat
          )
            throw new ImageGenerationError('当前出图连接已停用或发生变更，未发送出图请求。')
          return latest
        }
        const out = await executeImageBatch(
          ctx,
          ctx.currentToolCallId,
          parsed.frames,
          connection,
          binding,
          attachments.filter((file) => isSupportedImageAttachment(file) || /^image\//i.test(file.type ?? '')),
          verify,
          false,
          imageEditBase
        )
        const paths =
          out.result?.items
            .filter((item) => item.imageFrame && item.imageFrame.index >= out.first)
            .map((item) => item.path) ?? []
        if (!out.completed) return fail(out.errors.slice(0, MAX_INLINE_ERRORS).join('；') || '未生成图片。')
        const message = out.errors.length
          ? '部分图片已生成；如实说明哪些帧没有完成，不要自动重试。'
          : '已保存本次请求的原图并登记为本轮成果。若用户要求的画面已全部完成则直接答复；若还有明确要求的后续分镜或画面，请在当前轮继续调用 generate_image 按顺序完成。'
        return {
          success: !out.errors.length,
          output: JSON.stringify({
            completed: out.completed,
            requested: parsed.frames.length,
            ...(paths.length > MAX_INLINE_PATHS ? { firstFrame: out.first, lastFrame: out.first + parsed.frames.length - 1 } : {}),
            message,
            ...summarizeBatchPaths(paths),
            ...summarizeBatchErrors(out.errors)
          }),
          ...(out.changes.length === 1 ? { change: out.changes[0] } : { changes: out.changes }),
          metadata: imageDeliveryReceipt(parsed.only && !out.errors.length)
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return fail(
          err instanceof ImageGenerationError
            ? err.message
            : '未能完成出图或保存到当前工作区。没有自动重试，请检查图像模型及工作区。'
        )
      }
    }
  }
  trusted.add(tool)
  return tool
}
