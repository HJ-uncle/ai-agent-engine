import { describe, expect, it } from 'vitest'
import { mediaTurnOverridesForChat, readMediaTurnOverrides, sameMediaTurnOverrides } from './media-turn-overrides-contract.js'

const connectionId = 'image-connection'
const image = { version: 1, image: { connectionId, aspectRatio: '9:16', size: '1152x2048', quality: 'high' } }

describe('mediaTurnOverridesV1', () => {
  it('accepts and preserves explicitly changed image fields only', () => {
    expect(readMediaTurnOverrides(image)).toEqual(image)
    expect(readMediaTurnOverrides({ version: 1, image: { connectionId, quality: 'low' } })).toEqual({ version: 1, image: { connectionId, quality: 'low' } })
    expect(sameMediaTurnOverrides(image, structuredClone(image))).toBe(true)
    expect(sameMediaTurnOverrides(image, { ...image, image: { ...image.image, quality: 'low' } })).toBe(false)
  })

  it.each([
    [{ version: 1 }],
    [{ version: 1, image: { connectionId } }],
    [{ version: 1, image: { ...image.image, quality: 'ultra' } }],
    [{ version: 1, image: { ...image.image, size: '1024x1024' } }],
    [{ version: 1, image: { ...image.image, extra: 'ignored?' } }]
  ])('rejects malformed or unsupported image settings: %j', value => {
    expect(() => readMediaTurnOverrides(value)).toThrow()
  })

  it('binds overrides to a new image turn and its exact selected connection', () => {
    const body = { message: 'a lighthouse', requiredModelKind: 'image', modelRef: connectionId, mediaTurnOverrides: image }
    expect(mediaTurnOverridesForChat(body)).toEqual(image)
    expect(() => mediaTurnOverridesForChat({ ...body, modelRef: 'other' })).toThrow('连接不匹配')
    expect(() => mediaTurnOverridesForChat({ ...body, continuation: {} })).toThrow('新一轮')
    expect(() => mediaTurnOverridesForChat({ ...body, requiredModelKind: undefined })).toThrow()
    expect(() => mediaTurnOverridesForChat({ ...body, modelRef: 'video-connection', requiredModelKind: undefined, mediaTurnOverrides: { version: 1, video: { connectionId: 'video-connection', duration: '4s' } } })).toThrow()
  })
})
