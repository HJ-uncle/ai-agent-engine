import { expect, it } from 'vitest'
import { publicRequestConfig, resumableRequest } from '../../../storage/root-runs/index.js'

it('resuming a parked edit preserves its selected connection and ordered sources without storing or publicly exposing the uploads', () => {
  const original = { name: 'uploads/cat.png', type: 'image/png', attachmentId: 'att-cat', sourceImage: { runId: 'draw-run', assetId: 'cat' } }
  const uploaded = { name: 'uploads/bottle.png', type: 'image/png', attachmentId: 'att-bottle', displayName: '瓶子.png' }
  const inline = { name: 'invalid.png', type: 'image/png', content: 'inline-contents-should-never-be-persisted' }
  const imageEditBase = { attachmentId: 'att-cat', sha256: 'a'.repeat(64) }
  const resumed = resumableRequest({ model: 'text', modelRef: 'text-connection', imageGenerationModelRef: 'studio-connection', attachments: [original, uploaded, inline], imageEditBase })
  expect(resumed).toMatchObject({ imageGenerationModelRef: 'studio-connection', modelRef: 'text-connection', imageEditBase })
  expect(resumed.attachments).toEqual([original, uploaded, { name: 'invalid.png', type: 'image/png', encoding: 'base64' }])
  expect(resumableRequest(resumed)).toEqual(resumed)
  expect(publicRequestConfig(resumed)).toEqual({ imageGenerationModelRef: 'studio-connection' })
  expect(resumableRequest({ model: 'text', attachments: [inline], imageEditBase })).not.toHaveProperty('imageEditBase')
  expect(resumableRequest({ model: 'text', attachments: [inline] })).not.toHaveProperty('attachments')

  const resumedMusic = resumableRequest({ model: 'text', audioMusicModelRef: 'music-connection', attachments: [uploaded] })
  expect(resumedMusic).toMatchObject({ audioMusicModelRef: 'music-connection', attachments: [uploaded] })
  expect(publicRequestConfig(resumedMusic)).toEqual({ audioMusicModelRef: 'music-connection' })

  const resumedTts = resumableRequest({ model: 'text', audioTtsModelRef: 'tts-connection', attachments: [uploaded] })
  expect(resumedTts).toMatchObject({ audioTtsModelRef: 'tts-connection', attachments: [uploaded] })
  expect(publicRequestConfig(resumedTts)).toEqual({ audioTtsModelRef: 'tts-connection' })

  const mediaTurnOverrides = { version: 1, image: { connectionId: 'image-connection', aspectRatio: '9:16', size: '1152x2048', quality: 'high' } }
  const resumedImage = resumableRequest({ model: 'image-connection', modelKind: 'image', mediaTurnOverrides })
  expect(resumedImage.mediaTurnOverrides).toEqual(mediaTurnOverrides)
  expect(publicRequestConfig(resumedImage)).toEqual({ modelKind: 'image', mediaTurnOverrides })
  expect(resumableRequest(resumedImage)).toEqual(resumedImage)
})
