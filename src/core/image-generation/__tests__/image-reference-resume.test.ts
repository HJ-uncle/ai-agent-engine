import { expect, it } from 'vitest'
import { publicRequestConfig, resumableRequest } from '../../../storage/root-runs/index.js'

it('resuming a parked edit preserves its selected connection and ordered sources without storing or publicly exposing the uploads', () => {
  const original = { name: 'uploads/cat.png', type: 'image/png', sourceImage: { runId: 'draw-run', assetId: 'cat' } }
  const uploaded = { name: 'uploads/bottle.png', type: 'image/png', displayName: '瓶子.png' }
  const inline = { name: 'invalid.png', type: 'image/png', content: 'inline-contents-should-never-be-persisted' }
  const resumed = resumableRequest({ model: 'text', modelRef: 'text-connection', imageGenerationModelRef: 'studio-connection', attachments: [original, uploaded, inline] })
  expect(resumed).toMatchObject({ imageGenerationModelRef: 'studio-connection', modelRef: 'text-connection' })
  expect(resumed.attachments).toEqual([original, uploaded, { name: 'invalid.png', type: 'image/png', encoding: 'base64' }])
  expect(resumableRequest(resumed)).toEqual(resumed)
  expect(publicRequestConfig(resumed)).toEqual({ imageGenerationModelRef: 'studio-connection' })
  expect(resumableRequest({ model: 'text', attachments: [inline] })).not.toHaveProperty('attachments')
})
