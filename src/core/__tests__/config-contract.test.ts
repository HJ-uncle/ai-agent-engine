import { describe, expect, it } from 'vitest'
import { inspectAetherConfigContract } from '../config-contract.js'

describe('aether config contract', () => {
  it('accepts the current descriptor from the response envelope', () => {
    expect(inspectAetherConfigContract({
      contract: { id: 'aether.engine.config', version: 1, schema: 'aether://config-contract/v1' },
    })).toMatchObject({ status: 'compatible' })
  })

  it('warns on a newer or unrelated Engine while keeping missing descriptors compatible', () => {
    expect(inspectAetherConfigContract({
      launchContract: { configContract: { id: 'aether.engine.config', version: 2, schema: 'aether://config-contract/v2' } },
    })).toMatchObject({ status: 'unsupported-version', version: 2 })
    expect(inspectAetherConfigContract({ contract: { id: 'other.engine', version: 1, schema: 'other://v1' } })).toMatchObject({ status: 'unknown-id' })
    expect(inspectAetherConfigContract({})).toEqual({ status: 'missing' })
  })
})
