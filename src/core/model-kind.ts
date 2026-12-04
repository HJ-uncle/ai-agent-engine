export type ModelKind = 'chat' | 'image'
export const IMAGE_TURN_CANNOT_CONTINUE = '图片生成无法续跑，避免重复出图，请用新消息明确开始一次生成。'

/** Pre-category records and Codex catalogs often contain only the upstream model ID. */
export function modelKindOf(model: { modelId: string; modelKind?: unknown }): ModelKind {
  if (model.modelKind === 'chat' || model.modelKind === 'image') return model.modelKind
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
  if (value === 'chat' || value === 'image') return value
  throw new Error('模型用途必须是 chat 或 image。')
}
