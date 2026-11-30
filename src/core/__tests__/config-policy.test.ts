import { describe, expect, it } from 'vitest'
import {
  fileConfigEnvPolicy,
  isManagedConfigEnvKeyAllowed,
  restrictProjectEnv,
  restrictUserEnv,
} from '../config-policy.js'

describe('file configuration environment policy', () => {
  it('accepts only declared non-secret user keys', () => {
    expect(restrictUserEnv({
      OSM_MODE: 'balanced',
      MAX_ITERATIONS: '12',
      UNKNOWN_PLUGIN_FLAG: 'ignored',
      OPENAI_API_KEY: 'must-not-enter-from-user-file',
      NODE_OPTIONS: '--require=evil.cjs',
      AETHER_GLOBAL_DIR: 'C:/outside',
    })).toEqual({ OSM_MODE: 'balanced', MAX_ITERATIONS: '12' })
    expect(fileConfigEnvPolicy('OPENAI_API_KEY')).toBeUndefined()
    expect(fileConfigEnvPolicy('MAX_ITERATIONS')).toMatchObject({ phase: 'runtime', secret: false })
  })

  it('limits trusted project env to project-safe behavior fields', () => {
    expect(restrictProjectEnv({
      MAX_ITERATIONS: '12',
      TOKEN_BUDGET: '1000',
      DEFAULT_SECURITY_MODE: 'full-access',
      SKILLS_ROOT: 'C:/project/skills',
      OPENAI_API_KEY: 'must-not-enter-from-project',
    })).toEqual({ MAX_ITERATIONS: '12', TOKEN_BUDGET: '1000' })
  })

  it('keeps managed settings typed while allowing operator-only secrets', () => {
    expect(isManagedConfigEnvKeyAllowed('OPENAI_API_KEY')).toBe(true)
    expect(isManagedConfigEnvKeyAllowed('AETHER_WORKSPACE_RUNTIME')).toBe(true)
    expect(isManagedConfigEnvKeyAllowed('WORKSPACE_ROOT')).toBe(false)
    expect(isManagedConfigEnvKeyAllowed('AETHER_GLOBAL_DIR')).toBe(false)
    expect(isManagedConfigEnvKeyAllowed('NODE_OPTIONS')).toBe(false)
    expect(isManagedConfigEnvKeyAllowed('UNKNOWN_PLUGIN_FLAG')).toBe(false)
  })
})
