import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { modelGatewayRoutes } from '../model-gateways.js'

// Capability discovery must also work for an account that has never configured a model.
vi.mock('../../../../utils/encryption.js', () => ({ ModelCredentialDecryptionError: class extends Error {} }))
vi.mock('../../../../storage/models/model-gateways.js', () => ({ ModelGatewayStore: class {}, presentGatewayModel: vi.fn() }))

it('declares standalone image generation independently of Responses import and any stored account models', async () => {
  const app = Fastify({ logger: false }).register(modelGatewayRoutes)
  try {
    const response = await app.inject({ method: 'GET', url: '/api/v1/model-gateways/capabilities' })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({ supported: true, formats: ['openai-responses'], standaloneImageGeneration: true, responsesImageGeneration: true, imageEditBase: true, imageRequestHeaders: true, directMediaV1: true })
  } finally { await app.close() }
})
