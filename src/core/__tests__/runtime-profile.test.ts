import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyManagedRuntimeEnvironment, applyRuntimeProfileDefaults, bootstrapRuntimeEnvironment, MANAGED_KEYS, resolveRuntimeInstructionPolicy, resolveRuntimeLaunchConfig, resolveRuntimeWorkspaceRoot, runtimeFeatures, runtimeLaunchSummary } from '../runtime-profile.js'

describe('runtime profile', () => {
  it('keeps legacy SQLite adapters in memory while retaining a minimal association store', () => {
    const env: NodeJS.ProcessEnv = { AETHER_RUNTIME_PROFILE: 'cli-lite' }
    const features = applyRuntimeProfileDefaults('cli-lite', env)

    expect(features.profile).toBe('cli-lite')
    expect(features.modelStore).toBe('file')
    expect(features.configStore).toBe('file')
    expect(features.historyBackend).toBe('jsonl')
    expect(features.sqliteMode).toBe('memory')
    expect(features.associationStore).toBe('sqlite')
    expect(features.associationSchema).toBe('coordination-only')
    expect(features.memory).toBe(false)
    expect(features.cron).toBe(false)
    expect(env.AETHER_MODEL_STORE).toBe('file')
    expect(env.HISTORY_BACKEND).toBe('jsonl')
    expect(env.AETHER_SQLITE_MODE).toBe('memory')
    expect(env.AETHER_SQLITE_SCHEMA).toBe('coordination-only')
  })


  it('uses cli-lite when no launcher profile is supplied', () => {
    const env: NodeJS.ProcessEnv = {}
    const features = runtimeFeatures(env)

    expect(features.profile).toBe('cli-lite')
    expect(features.sqliteMode).toBe('memory')
    expect(features.modelStore).toBe('file')
    expect(features.configStore).toBe('file')
    expect(features.associationStore).toBe('sqlite')
  })

  it('preserves an explicit full profile and persistent SQLite mode', () => {
    const env: NodeJS.ProcessEnv = {
      AETHER_RUNTIME_PROFILE: 'full',
      AETHER_MODEL_STORE: 'sqlite',
      HISTORY_BACKEND: 'sqlite',
      AETHER_SQLITE_MODE: 'persistent',
    }
    const features = runtimeFeatures(env)

    expect(features.profile).toBe('full')
    expect(features.modelStore).toBe('sqlite')
    expect(features.configStore).toBe('sqlite')
    expect(features.historyBackend).toBe('sqlite')
    expect(features.sqliteMode).toBe('persistent')
    expect(features.associationStore).toBe('sqlite')
    expect(features.associationSchema).toBe('full')
    expect(features.memory).toBe(true)
    expect(features.cron).toBe(true)
  })

  it('reports the legacy DATA_DIR for full profile instead of the cli-lite association path', () => {
    const dataDir = path.resolve('.e2e-tmp', 'runtime-full', 'agent.db')
    const env: NodeJS.ProcessEnv = {
      AETHER_RUNTIME_PROFILE: 'full',
      DATA_DIR: dataDir,
    }
    const launch = resolveRuntimeLaunchConfig({ workspaceRoot: process.cwd(), env })
    expect(launch.storage.associatedDb).toBe(dataDir)
    expect(launch.storage.historyDataDir).toBe(dataDir)
  })
  it('resolves the same workspace project config for every launcher', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-launch-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    fs.mkdirSync(path.join(project, '.ae'), { recursive: true })
    fs.writeFileSync(path.join(project, '.ae', 'aether.json'), JSON.stringify({ runtimeProfile: 'full' }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = { AETHER_GLOBAL_DIR: globalDir }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      expect(launch.workspaceRoot).toBe(path.resolve(project))
      expect(launch.globalDir).toBe(path.resolve(globalDir))
      expect(launch.profile).toBe('full')
      expect(launch.modelStore).toBe('sqlite')
      expect(launch.sources.runtimeProfile).toMatchObject({
        source: 'project', locked: false, phase: 'startup', mergePolicy: 'replace', requirementKind: 'default',
      })
      expect(launch.sources.modelStore.source).toBe('default')
      expect(env.WORKSPACE_ROOT).toBe(path.resolve(project))
      expect(launch.features.sqliteMode).toBe('persistent')
      expect(launch.environment).toMatchObject({
        WORKSPACE_ROOT: path.resolve(project),
        AETHER_GLOBAL_DIR: path.resolve(globalDir),
        ENABLE_LONG_TERM_MEMORY: 'true',
        AETHER_CRON_ENABLED: 'true',
      })
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('distinguishes built-in defaults from managed requirements in the launch contract', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-source-metadata-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    const managedRoot = path.join(base, 'managed')
    const managedDir = path.join(managedRoot, 'Aether')
    fs.mkdirSync(path.join(project, '.ae'), { recursive: true })
    fs.mkdirSync(managedDir, { recursive: true })
    fs.writeFileSync(path.join(managedDir, 'settings.json'), JSON.stringify({
      projectConfigMode: 'instructions-only',
      env: { AETHER_WORKSPACE_RUNTIME: 'restricted-files' },
    }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = {
        AETHER_GLOBAL_DIR: globalDir,
        PROGRAMDATA: managedRoot,
      }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      expect(launch.sources.modelStore).toMatchObject({
        source: 'default', locked: false, phase: 'startup', mergePolicy: 'default', requirementKind: 'default',
      })
      expect(launch.sources.projectConfigMode).toMatchObject({
        source: 'managed', locked: true, lockedBy: 'startup-boundary', phase: 'startup',
        mergePolicy: 'restrict', requirementKind: 'hard-boundary',
      })
      expect(launch.sources.workspaceRuntime).toMatchObject({
        source: 'managed', locked: true, lockedBy: 'startup-boundary', phase: 'startup',
        mergePolicy: 'restrict', requirementKind: 'hard-boundary',
      })
      expect(launch.sources.maxIterations).toMatchObject({
        source: 'default', locked: false, phase: 'runtime', mergePolicy: 'default', requirementKind: 'default',
      })
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('lets an explicit value override a managed default but not an operator requirement', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-managed-default-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    const managedRoot = path.join(base, 'managed')
    const managedDir = path.join(managedRoot, 'Aether')
    fs.mkdirSync(path.join(project, '.ae'), { recursive: true })
    fs.mkdirSync(managedDir, { recursive: true })
    fs.writeFileSync(path.join(managedDir, 'settings.json'), JSON.stringify({
      modelStore: 'sqlite',
      osmMode: 'methodology',
      projectConfigMode: 'instructions-only',
    }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = {
        AETHER_GLOBAL_DIR: globalDir,
        PROGRAMDATA: managedRoot,
        OSM_MODE: 'balanced',
        AETHER_PROJECT_CONFIG_MODE: 'trusted',
      }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      expect(launch.sources.osmMode).toMatchObject({ source: 'explicit', locked: false })
      expect(launch.environment.OSM_MODE).toBe('balanced')
      expect(launch.projectConfigMode).toBe('instructions-only')
      expect(launch.sources.projectConfigMode).toMatchObject({ source: 'managed', locked: true, lockedBy: 'startup-boundary' })
      const managedDefaultLaunch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env: {
        AETHER_GLOBAL_DIR: globalDir, PROGRAMDATA: managedRoot,
      } })
      expect(managedDefaultLaunch.sources.osmMode).toMatchObject({
        source: 'managed', locked: false, requirementKind: 'managed-default', phase: 'runtime', mergePolicy: 'replace',
      })
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('lets an explicit lightweight launcher override project profile without losing project root', () => {
    const env: NodeJS.ProcessEnv = { WORKSPACE_ROOT: 'relative-project' }
    const root = resolveRuntimeWorkspaceRoot('fallback', env)
    const launch = resolveRuntimeLaunchConfig({ workspaceRoot: root, profile: 'cli-lite', modelStore: 'file', env })
    expect(root).toBe(path.resolve('relative-project'))
    expect(launch.profile).toBe('cli-lite')
    expect(launch.modelStore).toBe('file')
    expect(env.AETHER_RUNTIME_PROFILE).toBe('cli-lite')
    expect(env.AETHER_MODEL_STORE).toBe('file')
    expect(env.WORKSPACE_ROOT).toBe(root)
  })

  it('rebuilds profile defaults when the same launcher environment changes profile', () => {
    const env: NodeJS.ProcessEnv = {}
    const first = resolveRuntimeLaunchConfig({ workspaceRoot: process.cwd(), profile: 'cli-lite', env })
    expect(first.features.modelStore).toBe('file')
    expect(first.features.historyBackend).toBe('jsonl')

    const second = resolveRuntimeLaunchConfig({ workspaceRoot: process.cwd(), profile: 'full', env })
    expect(second.profile).toBe('full')
    expect(second.features.modelStore).toBe('sqlite')
    expect(second.features.configStore).toBe('sqlite')
    expect(second.features.historyBackend).toBe('sqlite')
    expect(second.features.sqliteMode).toBe('persistent')
    expect(second.features.associationSchema).toBe('full')
  })

  it('keeps project instructions available while blocking project launch config in instructions-only mode', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-project-trust-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    fs.mkdirSync(path.join(project, '.ae'), { recursive: true })
    fs.writeFileSync(path.join(project, '.ae', 'aether.json'), JSON.stringify({ runtimeProfile: 'full' }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = { AETHER_GLOBAL_DIR: globalDir, AETHER_PROJECT_CONFIG_MODE: 'instructions-only' }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      expect(launch.profile).toBe('cli-lite')
      expect(launch.projectConfigMode).toBe('instructions-only')
      expect(launch.environment.AETHER_PROJECT_CONFIG_MODE).toBe('instructions-only')
      expect(launch.sources.runtimeProfile.source).toBe('default')
      expect(launch.sources.projectConfigMode.source).toBe('explicit')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('loads a named user profile between the base user file and project overrides', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-profile-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    fs.mkdirSync(path.join(project, '.ae'), { recursive: true })
    fs.mkdirSync(path.join(globalDir, 'profiles'), { recursive: true })
    fs.writeFileSync(path.join(globalDir, 'aether.json'), JSON.stringify({ configProfile: 'code', defaultSecurityMode: 'safe' }), 'utf8')
    fs.writeFileSync(path.join(globalDir, 'profiles', 'code.json'), JSON.stringify({ runtimeProfile: 'full', modelStore: 'sqlite' }), 'utf8')
    fs.writeFileSync(path.join(project, '.ae', 'aether.json'), JSON.stringify({ runtimeProfile: 'cli-lite' }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = { AETHER_GLOBAL_DIR: globalDir }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      expect(launch.configProfile).toBe('code')
      expect(launch.profile).toBe('cli-lite')
      expect(launch.modelStore).toBe('sqlite')
      expect(launch.configFiles.profile).toBe(path.join(globalDir, 'profiles', 'code.json'))
      expect(runtimeLaunchSummary(launch, { redactPaths: true })).not.toHaveProperty('storage')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('uses the launcher environment when selecting a named profile in an injected environment', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-profile-env-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(globalDir, 'profiles'), { recursive: true })
    fs.writeFileSync(path.join(globalDir, 'profiles', 'review.json'), JSON.stringify({ runtimeProfile: 'full' }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = { AETHER_GLOBAL_DIR: globalDir, AETHER_CONFIG_PROFILE: 'review' }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      expect(launch.configProfile).toBe('review')
      expect(launch.profile).toBe('full')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('accepts the associated SQLite schema from user configuration', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-schema-config-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(globalDir, { recursive: true })
    fs.writeFileSync(path.join(globalDir, 'aether.json'), JSON.stringify({ sqliteSchema: 'full' }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = { AETHER_GLOBAL_DIR: globalDir }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      expect(launch.profile).toBe('cli-lite')
      expect(launch.features.associationSchema).toBe('full')
      expect(launch.environment.AETHER_SQLITE_SCHEMA).toBe('full')
      expect(launch.sources.sqliteSchema.source).toBe('user')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('applies managed launch fields before static bootstrap consumers observe the environment', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-managed-bootstrap-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    const programData = path.join(base, 'program-data')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(programData, 'Aether'), { recursive: true })
    fs.writeFileSync(path.join(programData, 'Aether', 'settings.json'), JSON.stringify({ runtimeProfile: 'full', modelStore: 'sqlite' }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = { AETHER_GLOBAL_DIR: globalDir, PROGRAMDATA: programData, AETHER_RUNTIME_PROFILE: 'cli-lite', AETHER_MODEL_STORE: 'file' }
      expect(bootstrapRuntimeEnvironment(project, env)).toBe('full')
      expect(env.AETHER_RUNTIME_PROFILE).toBe('full')
      expect(env.AETHER_MODEL_STORE).toBe('sqlite')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('applies managed launch fields last so every launcher observes the same contract', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-managed-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    const programData = path.join(base, 'program-data')
    fs.mkdirSync(path.join(project, '.ae'), { recursive: true })
    fs.mkdirSync(path.join(programData, 'Aether'), { recursive: true })
    fs.writeFileSync(path.join(project, '.ae', 'aether.json'), JSON.stringify({ runtimeProfile: 'full', modelStore: 'sqlite' }), 'utf8')
    fs.writeFileSync(path.join(programData, 'Aether', 'settings.json'), JSON.stringify({
      runtimeProfile: 'full', modelStore: 'sqlite', projectDocMaxBytes: 65536,
    }), 'utf8')
    try {
      const env: NodeJS.ProcessEnv = {
        AETHER_GLOBAL_DIR: globalDir,
        PROGRAMDATA: programData,
        AETHER_RUNTIME_PROFILE: 'cli-lite',
        AETHER_MODEL_STORE: 'file',
        AETHER_PROJECT_DOC_MAX_BYTES: '8192',
      }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, profile: 'cli-lite', modelStore: 'file', env })
      expect(launch.profile).toBe('full')
      expect(launch.modelStore).toBe('sqlite')
      expect(launch.instructionPolicy.maxBytes).toBe(65536)
      expect(launch.environment).toMatchObject({
        AETHER_RUNTIME_PROFILE: 'full',
        AETHER_MODEL_STORE: 'sqlite',
        AETHER_PROJECT_DOC_MAX_BYTES: '65536',
      })
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('propagates the bounded instruction policy through the launch contract', () => {
    const env: NodeJS.ProcessEnv = {
      AETHER_RUNTIME_PROFILE: 'cli-lite',
      AETHER_PROJECT_DOC_MAX_BYTES: '65536',
      AETHER_PROJECT_DOC_FALLBACK_FILENAMES: JSON.stringify(['TEAM_GUIDE.md', 'AGENTS.md']),
    }
    const policy = resolveRuntimeInstructionPolicy(env)
    expect(policy).toEqual({ maxBytes: 65536, fallbackFilenames: ['TEAM_GUIDE.md', 'AGENTS.md'] })
    const launch = resolveRuntimeLaunchConfig({ workspaceRoot: process.cwd(), env })
    expect(launch.instructionPolicy).toEqual(policy)
    expect(launch.environment.AETHER_PROJECT_DOC_MAX_BYTES).toBe('65536')
  })

  it('reports configuration drift without exposing values or secrets', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-config-diagnostics-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    fs.mkdirSync(path.join(project, '.ae'), { recursive: true })
    fs.mkdirSync(globalDir, { recursive: true })
    fs.writeFileSync(path.join(globalDir, 'aether.json'), JSON.stringify({
      typoModel: 'do-not-print-this-value',
      env: {
        UNKNOWN_FILE_ENV: 'do-not-print-this-secret-like-value',
      },
    }), 'utf8')
    fs.writeFileSync(path.join(project, '.ae', 'aether.json'), JSON.stringify({
      defaultSecurityMode: 'full-access',
      agent: { unknownBudget: 'ignored' },
    }), 'utf8')
    try {
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env: { AETHER_GLOBAL_DIR: globalDir } })
      const diagnostics = launch.environmentSummary.diagnostics
      expect(diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ scope: 'user', kind: 'unknown-key', key: 'typoModel' }),
        expect.objectContaining({ scope: 'user', kind: 'unknown-env-key', key: 'env.UNKNOWN_FILE_ENV' }),
        expect.objectContaining({ scope: 'project', kind: 'disallowed-key', key: 'defaultSecurityMode' }),
        expect.objectContaining({ scope: 'project', kind: 'disallowed-key', key: 'agent.unknownBudget' }),
      ]))
      expect(diagnostics.every(item => !item.message.includes('do-not-print'))).toBe(true)
      expect(launch.environmentSummary.warnings.some(message => message.includes('UNKNOWN_FILE_ENV'))).toBe(true)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('respects managedRequirement vs managed default for keys inside managed.env and tracks MANAGED_KEYS only on process.env', () => {
    const base = fs.mkdtempSync(path.resolve('.e2e-tmp', 'runtime-managed-env-policy-'))
    const project = path.join(base, 'project')
    const globalDir = path.join(base, 'global')
    const programData = path.join(base, 'program-data')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(programData, 'Aether'), { recursive: true })
    fs.writeFileSync(path.join(programData, 'Aether', 'settings.json'), JSON.stringify({
      env: {
        OSM_MODE: 'off',
        DEFAULT_SECURITY_MODE: 'safe',
        AETHER_INSTANCE_TOKEN: 'managed-token',
      },
    }), 'utf8')
    const beforeManaged = new Set(MANAGED_KEYS)
    try {
      const env: NodeJS.ProcessEnv = {
        AETHER_GLOBAL_DIR: globalDir,
        PROGRAMDATA: programData,
        OSM_MODE: 'max',
        DEFAULT_SECURITY_MODE: 'full-access',
        AETHER_INSTANCE_TOKEN: 'inherited-token',
      }
      const launch = resolveRuntimeLaunchConfig({ workspaceRoot: project, env })
      // OSM_MODE has no managedRequirement, so explicit env wins over managed.env default.
      expect(env.OSM_MODE).toBe('max')
      expect(launch.sources.osmMode.source).toBe('explicit')
      // DEFAULT_SECURITY_MODE is an operator-requirement and overrides explicit env.
      expect(env.DEFAULT_SECURITY_MODE).toBe('safe')
      expect(launch.sources.defaultSecurityMode).toMatchObject({ source: 'managed', locked: true })
      // Non-ENV_SOURCE_FIELDS operator env key still overrides inherited value.
      expect(env.AETHER_INSTANCE_TOKEN).toBe('managed-token')
      // Resolving against an isolated env object must not mutate process-global MANAGED_KEYS.
      expect([...MANAGED_KEYS]).toEqual([...beforeManaged])

      // Applying against process.env records managed keys.
      const prevProgramData = process.env.PROGRAMDATA
      const prevSec = process.env.DEFAULT_SECURITY_MODE
      const prevToken = process.env.AETHER_INSTANCE_TOKEN
      try {
        process.env.PROGRAMDATA = programData
        applyManagedRuntimeEnvironment(launch)
        expect(MANAGED_KEYS.has('DEFAULT_SECURITY_MODE')).toBe(true)
        expect(MANAGED_KEYS.has('AETHER_INSTANCE_TOKEN')).toBe(true)
      } finally {
        MANAGED_KEYS.clear()
        for (const k of beforeManaged) MANAGED_KEYS.add(k)
        if (prevProgramData === undefined) delete process.env.PROGRAMDATA
        else process.env.PROGRAMDATA = prevProgramData
        if (prevSec === undefined) delete process.env.DEFAULT_SECURITY_MODE
        else process.env.DEFAULT_SECURITY_MODE = prevSec
        if (prevToken === undefined) delete process.env.AETHER_INSTANCE_TOKEN
        else process.env.AETHER_INSTANCE_TOKEN = prevToken
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
})

