export type ModelKind = 'chat' | 'image' | 'video' | 'audio'
export const IMAGE_TURN_CANNOT_CONTINUE = '图片生成无法续跑，避免重复出图，请用新消息明确开始一次生成。'

export function isMediaModelKind(kind: ModelKind): boolean {
  return kind === 'image' || kind === 'video' || kind === 'audio'
}

/** Pre-category records and Codex catalogs often contain only the upstream model ID. */
export function modelKindOf(model: { modelId: string; modelKind?: unknown }): ModelKind {
  if (model.modelKind === 'chat' || model.modelKind === 'image' || model.modelKind === 'video' || model.modelKind === 'audio') {
    return model.modelKind
  }
  return /^(?:gpt-image(?:-|$)|dall-e-(?:2|3)$|chatgpt-image-latest$)/i.test(model.modelId) ? 'image' : 'chat'
}

export class ImageHostModelError extends Error {}
/** The host routes only this explicitly selected image tool on the same connection. */
export function checkedImageHostModel(model: { modelId: string; modelKind?: unknown }, value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  if (modelKindOf(model) !== 'image') throw new ImageHostModelError('只有图像生成模型可以配置 Responses 调用模型。')
  if (typeof value !== 'string' || !value.length || value.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(value) || value === model.modelId) {
    throw new ImageHostModelError('请填写同一网关的对话调用模型 ID（1–256 个字符，不含空白且不能是图像模型自身）。')
  }
  return value
}

export function checkedModelKind(value: unknown): ModelKind | undefined {
  if (value === undefined || value === null) return undefined
  if (value === 'chat' || value === 'image' || value === 'video' || value === 'audio') return value
  throw new Error('模型用途必须是 chat、image、video 或 audio。')
}

export interface ImageEditBase {
  attachmentId: string
  sha256: string
}

export const INVALID_IMAGE_EDIT_BASE = '本轮底图已不可用或原件已改变，请重新指定或解除底图。'
export const INVALID_IMAGE_EDIT_BASE_ROUTE = '本轮已指定底图，请选择图像模型，或为当前对话配置出图模型后再发送。'

export function isImageConnectionRef(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value)
}

/** Missing means no explicit base; invalid saved or transmitted intent returns null and must be rejected. */
export function storedImageEditBase(value: unknown): ImageEditBase | null | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return null
  const keys = Object.keys(value)
  if (keys.length !== 2) return null
  const { attachmentId, sha256 } = value as Record<string, unknown>
  return typeof attachmentId === 'string' && attachmentId.trim() === attachmentId && attachmentId.length > 0 && attachmentId.length <= 4096 &&
    !/[\u0000-\u001f\u007f]/u.test(attachmentId) && typeof sha256 === 'string' && sha256.length === 64 && /^[a-f0-9]{64}$/u.test(sha256)
    ? { attachmentId, sha256 } : null
}

export function requireImageEditBaseAttachment<T>(base: ImageEditBase, attachments: readonly T[]): T & Record<string, unknown> {
  const matches = attachments.filter((item): item is T & Record<string, unknown> =>
    !!item && typeof item === 'object' && !Array.isArray(item) && 'attachmentId' in item && item.attachmentId === base.attachmentId)
  if (matches.length !== 1) throw new Error(INVALID_IMAGE_EDIT_BASE)
  return matches[0]
}

export function requireImageEditBaseRoute(requiredModelKind: unknown, imageGenerationModelRef: unknown): void {
  if (!(requiredModelKind === 'image' && imageGenerationModelRef === undefined ||
    requiredModelKind === undefined && isImageConnectionRef(imageGenerationModelRef))) {
    throw new Error(INVALID_IMAGE_EDIT_BASE_ROUTE)
  }
}
