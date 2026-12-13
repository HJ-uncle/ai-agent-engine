const RATIO = /^(\d+)\s*[:：]\s*(\d+)$/u
const PIXELS = /^(\d+)\s*[x×]\s*(\d+)$/iu
const LOOKS_LIKE_RATIO = /^(?:[+-]?\d+(?:\.\d+)?\s*[:：]|[:：]\s*\d)/u
const LOOKS_LIKE_PIXELS = /^(?:[+-]?\d+(?:\.\d+)?\s*[x×]|[x×]\s*\d)/iu

export type MediaPair = readonly [bigint, bigint]

export interface MediaResolutionDraft {
  aspectRatio: string
  resolution: string
  problem?: { field: 'aspectRatio' | 'resolution'; message: string }
}

function positivePair(value: string, pattern: RegExp): MediaPair | undefined {
  const match = value.length <= 64 ? pattern.exec(value) : null
  if (!match) return undefined
  const first = BigInt(match[1]), second = BigInt(match[2])
  return first > 0n && second > 0n ? [first, second] : undefined
}

export const mediaAspectPair = (value: string): MediaPair | undefined => positivePair(value, RATIO)
export const mediaPixelPair = (value: string): MediaPair | undefined => positivePair(value, PIXELS)

export function sameMediaRatio([width, height]: MediaPair, [a, b]: MediaPair): boolean {
  return width * b === height * a
}

export function readMediaResolutionDraft(aspect: string, size: string): MediaResolutionDraft {
  const aspectRatio = aspect.trim()
  const resolution = size.trim()
  const ratio = mediaAspectPair(aspectRatio)
  const pixels = mediaPixelPair(resolution)
  const draft = {
    aspectRatio: ratio ? ratio.join(':') : aspectRatio,
    resolution: pixels ? pixels.join('x') : resolution
  }
  if (!ratio && LOOKS_LIKE_RATIO.test(aspectRatio)) {
    return { ...draft, problem: { field: 'aspectRatio', message: '画幅须由两个正整数组成，例如 16:9。' } }
  }
  if (!pixels && LOOKS_LIKE_PIXELS.test(resolution)) {
    return { ...draft, problem: { field: 'resolution', message: '像素尺寸须为正整数宽×高，例如 2048x1152。' } }
  }
  if (ratio && pixels && !sameMediaRatio(pixels, ratio)) {
    return { ...draft, problem: { field: 'resolution', message: `像素尺寸与 ${draft.aspectRatio} 画幅不匹配，请选用匹配的预设或修改宽高。` } }
  }
  return draft
}
