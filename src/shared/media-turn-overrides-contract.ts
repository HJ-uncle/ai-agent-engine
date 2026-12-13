import { isImageConnectionRef as isMediaConnectionRef } from '../core/model-kind.js'
import { mediaAspectPair, mediaPixelPair, readMediaResolutionDraft } from './media-resolution.js'

export const MEDIA_TURN_CAPABILITY = 'mediaTurnOverridesV1'
export const MEDIA_TURN_SLOTS_CAPABILITY = 'mediaTurnOverridesSlots'
export const MEDIA_TURN_UNAVAILABLE = '当前引擎未确认支持本轮媒体参数，消息尚未发送。请更新配套引擎，或清空本轮参数。'
export const MEDIA_TURN_CONNECTION_CHANGED = '本轮媒体参数与所选模型连接不匹配。请重新选择原连接，或清空本轮参数。'
export const MEDIA_TURN_INVALID = '本轮媒体参数无效，请检查填写的值。'
export const MEDIA_TURN_FIELDS = {
  image: ['aspectRatio', 'size', 'quality'],
  video: ['aspectRatio', 'resolution', 'duration'],
  audioTts: ['voiceId', 'speed'],
  audioMusic: ['duration', 'outputFormat']
} as const

export type MediaTurnSlot = keyof typeof MEDIA_TURN_FIELDS
export type MediaTurnField = typeof MEDIA_TURN_FIELDS[MediaTurnSlot][number]
export const MEDIA_TURN_SLOTS = Object.keys(MEDIA_TURN_FIELDS) as MediaTurnSlot[]
type SlotParameters<Slot extends MediaTurnSlot> = { connectionId: string } & {
  [Field in typeof MEDIA_TURN_FIELDS[Slot][number]]?: Field extends 'speed' ? number : string
}
export type MediaTurnOverrides = { version: 1 } & { [Slot in MediaTurnSlot]?: SlotParameters<Slot> }

interface MediaTurnRoute {
  requiredModelKind?: unknown
  model?: unknown
  modelRef?: unknown
  videoGenerationModelRef?: unknown
  audioTtsModelRef?: unknown
  audioMusicModelRef?: unknown
}

function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new Error(MEDIA_TURN_INVALID)
  }
  return value as Record<string, unknown>
}

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(MEDIA_TURN_INVALID)
  }
  return value
}

export function readMediaTurnSpeed(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.1 || value > 4 || Number(value.toFixed(2)) !== value) {
    throw new Error('语速须为 0.1 到 4 之间的倍率，最多两位小数。')
  }
  return value
}

export function readMediaTurnOverrides(value: unknown, route?: MediaTurnRoute): MediaTurnOverrides | undefined {
  if (value === undefined) return undefined
  const input = record(value, ['version', ...MEDIA_TURN_SLOTS])
  if (input.version !== 1 || (route?.requiredModelKind !== undefined && route.requiredModelKind !== 'image')) throw new Error(MEDIA_TURN_INVALID)
  const output: MediaTurnOverrides = { version: 1 }
  for (const slot of MEDIA_TURN_SLOTS) {
    if (!Object.hasOwn(input, slot)) continue
    const fields = MEDIA_TURN_FIELDS[slot]
    const item = record(input[slot], ['connectionId', ...fields])
    if (!isMediaConnectionRef(item.connectionId)) throw new Error(MEDIA_TURN_INVALID)
    const connectionId = item.connectionId
    if (route) {
      const image = route.requiredModelKind === 'image'
      const ref = slot === 'image' ? image && (route.modelRef ?? route.model) : !image && (
        slot === 'video' ? route.videoGenerationModelRef : slot === 'audioTts' ? route.audioTtsModelRef : route.audioMusicModelRef
      )
      if (connectionId !== ref) throw new Error(MEDIA_TURN_CONNECTION_CHANGED)
    }
    const params: { connectionId: string } & Partial<Record<MediaTurnField, string | number>> = { connectionId }
    for (const field of fields) {
      if (!Object.hasOwn(item, field)) continue
      params[field] = field === 'speed' ? readMediaTurnSpeed(item[field]) : text(item[field], field === 'voiceId' ? 128 : 64)
    }
    if (Object.keys(params).length === 1) throw new Error(MEDIA_TURN_INVALID)
    if (slot === 'image' || slot === 'video') {
      const aspect = typeof params.aspectRatio === 'string' ? params.aspectRatio : ''
      const dimension = slot === 'image' ? params.size : params.resolution
      const size = typeof dimension === 'string' ? dimension : ''
      const checked = readMediaResolutionDraft(aspect, size)
      if (checked.problem) throw new Error(checked.problem.message)
      if (checked.aspectRatio !== aspect || checked.resolution !== size) throw new Error(MEDIA_TURN_INVALID)
      if (aspect && aspect !== 'auto' && !mediaAspectPair(aspect)) {
        throw new Error('画幅须由两个正整数组成，例如 16:9，或使用自动画幅。')
      }
      if (slot === 'image' && mediaAspectPair(aspect) && size && !mediaPixelPair(size)) {
        throw new Error('已指定图像画幅，请填写匹配的像素尺寸，或将尺寸留空。')
      }
      if (slot === 'image' && params.quality !== undefined && !['auto', 'low', 'medium', 'high'].includes(params.quality as string)) {
        throw new Error(MEDIA_TURN_INVALID)
      }
    }
    Object.assign(output, { [slot]: params })
  }
  if (Object.keys(output).length === 1) throw new Error(MEDIA_TURN_INVALID)
  return output
}

export function mediaTurnOverridesForChat(body: Record<string, unknown>): MediaTurnOverrides | undefined {
  if (body.mediaTurnOverrides === undefined) return undefined
  if (typeof body.message !== 'string' || body.toolResponse !== undefined || body.continuation !== undefined || body.runId !== undefined) {
    throw new Error('本轮媒体参数只能用于发送新一轮消息。')
  }
  return readMediaTurnOverrides(body.mediaTurnOverrides, body)
}

export function sameMediaTurnOverrides(left: unknown, right: unknown): boolean {
  return JSON.stringify(readMediaTurnOverrides(left)) === JSON.stringify(readMediaTurnOverrides(right))
}
