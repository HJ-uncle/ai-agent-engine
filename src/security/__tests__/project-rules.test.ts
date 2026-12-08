import fs from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, initDb } from '../../storage/sqlite/db.js'
import { clearSecurityMode, policyEngine, setSecurityMode } from '../policy-engine.js'
import { loadProjectPolicyRules } from '../project-rules.js'

let root: string
const tenantId = 'project-rules-tenant'
const sessionId = 'project-rules-session'

beforeAll(async () => { await initDb() })
afterAll(() => { void closeDb() })

beforeEach(() => {
  root = fs.mkdtempSync(path.resolve('.e2e-tmp', 'project-rules-'))
  fs.mkdirSync(path.join(root, '.ae', 'rules'), { recursive: true })
  vi.stubEnv('AETHER_PROJECT_CONFIG_MODE', 'trusted')
  setSecurityMode(tenantId, sessionId, 'safe')
})

afterEach(async () => {
  clearSecurityMode(tenantId, sessionId)
  await policyEngine.resetDefaults()
  vi.unstubAllEnvs()
  const relative = path.relative(path.resolve('.e2e-tmp'), root)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Unsafe fixture: ${root}`)
  fs.rmSync(root, { recursive: true, force: true })
})

describe('project policy rules', () => {
  it('loads bounded JSON rules with provenance and ignores malformed entries', () => {
    const file = path.join(root, '.ae', 'rules', '10-project.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [
      { name: 'deny-node-version', command: 'node', argPattern: '^--version$', action: 'deny', priority: 1 },
      { name: 'invalid-command', command: 'node -e', action: 'allow' },
      { name: 'invalid-regex', command: 'npm', argPattern: '[', action: 'allow' },
    ] }), 'utf8')
    const result = loadProjectPolicyRules({ workspaceRoot: root })
    expect(result.rules).toHaveLength(1)
    expect(result.rules[0]).toMatchObject({ name: 'deny-node-version', sourceFile: file, sourceIndex: 0 })
    expect(result.sources).toEqual([{
      file,
      ruleCount: 1,
      bytes: expect.any(Number),
      warning: expect.stringContaining('invalid-command'),
    }])
    expect(result.sources[0].warning).toContain('invalid-regex')
  })

  it('does not load project rules outside trusted mode', () => {
    fs.writeFileSync(path.join(root, '.ae', 'rules', '10-project.json'), JSON.stringify({ version: 1, rules: [
      { name: 'deny-node', command: 'node', action: 'deny' },
    ] }), 'utf8')
    expect(loadProjectPolicyRules({ workspaceRoot: root, projectConfigMode: 'instructions-only' })).toMatchObject({
      mode: 'instructions-only', rules: [], sources: [{ ignored: true }],
    })
  })

  it('supports prefix and any-of command matchers without widening exact rules', async () => {
    fs.writeFileSync(path.join(root, '.ae', 'rules', '30-command-groups.json'), JSON.stringify({ version: 1, rules: [
      { name: 'deny-git-family', commandPrefix: 'git', action: 'deny' },
      { name: 'ask-interpreters', commands: ['node', 'python'], action: 'ask' },
    ] }), 'utf8')
    const loaded = loadProjectPolicyRules({ workspaceRoot: root })
    expect(loaded.rules).toMatchObject([
      { name: 'deny-git-family', command: '*', commandPrefix: 'git' },
      { name: 'ask-interpreters', command: '*', commands: ['node', 'python'] },
    ])
    const git = await policyEngine.evaluate({ command: 'git.exe', args: ['status'], tenantId, sessionId, workspaceRoot: root })
    expect(git).toMatchObject({ action: 'deny', ruleName: 'project:deny-git-family' })
    const python = await policyEngine.evaluate({ command: 'python', args: ['--version'], tenantId, sessionId, workspaceRoot: root })
    expect(python).toMatchObject({ action: 'ask', ruleName: 'project:ask-interpreters' })
  })

  it('validates inline match examples and carries rule justifications into policy checks', async () => {
    const file = path.join(root, '.ae', 'rules', '35-examples.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [
      {
        name: 'deny-git-push', commandPrefix: 'git', argPattern: '^push(?:\\s|$)', action: 'deny',
        justification: '推送前必须人工确认远端目标。',
        match: ['git push origin main', 'git.exe push origin release'],
        notMatch: ['git status'],
      },
      { name: 'invalid-example', command: 'node', action: 'deny', match: ['npm test'] },
    ] }), 'utf8')

    const loaded = loadProjectPolicyRules({ workspaceRoot: root })
    expect(loaded.rules).toHaveLength(1)
    expect(loaded.sources[0].warning).toContain('invalid-example')
    expect(loaded.sources[0].warning).toContain('match self-test failed')
    expect(loaded.rules[0]).toMatchObject({
      name: 'deny-git-push',
      justification: '推送前必须人工确认远端目标。',
      match: ['git push origin main', 'git.exe push origin release'],
      notMatch: ['git status'],
    })
    const result = await policyEngine.check({ command: 'git', args: ['push', 'origin', 'main'], tenantId, sessionId, workspaceRoot: root })
    expect(result.decision).toMatchObject({ action: 'deny' })
    expect(result.decision.reason).toContain('推送前必须人工确认远端目标。')
    expect(result.matchedRules[0]).toMatchObject({ justification: '推送前必须人工确认远端目标。' })
  })
  it('applies a trusted project rule before database defaults without bypassing hard delete boundaries', async () => {
    fs.writeFileSync(path.join(root, '.ae', 'rules', '10-project.json'), JSON.stringify({ version: 1, rules: [
      { name: 'deny-node-version', command: 'node', argPattern: '^--version$', action: 'deny', priority: 1 },
      { name: 'allow-rm', command: 'rm', action: 'allow', priority: 1 },
      { name: 'allow-sudo', command: 'sudo', action: 'allow', priority: 1 },
    ] }), 'utf8')
    const projectDecision = await policyEngine.evaluate({ command: 'node', args: ['--version'], tenantId, sessionId, workspaceRoot: root })
    expect(projectDecision).toMatchObject({ action: 'deny', ruleName: 'project:deny-node-version' })
    const sudoDecision = await policyEngine.evaluate({ command: 'sudo', args: ['id'], tenantId, sessionId, workspaceRoot: root })
    expect(sudoDecision.action).toBe('deny')
    const deleteDecision = await policyEngine.evaluate({ command: 'rm', args: ['fixture.txt'], tenantId, sessionId, workspaceRoot: root })
    expect(deleteDecision.action).toBe('deny')
    expect(deleteDecision.reason).toContain('delete_file')
  })

  it('chooses the most restrictive matching action instead of priority across sources', async () => {
    fs.writeFileSync(path.join(root, '.ae', 'rules', '10-project.json'), JSON.stringify({ version: 1, rules: [
      { name: 'project-ask-node', command: 'node', action: 'ask', priority: 1 },
    ] }), 'utf8')
    await policyEngine.upsertRule({ name: 'database-deny-node', command: 'node', action: 'deny', priority: 999, enabled: true })

    const decision = await policyEngine.evaluate({ command: 'node', args: ['--version'], tenantId, sessionId, workspaceRoot: root, projectConfigMode: 'trusted' })
    expect(decision).toMatchObject({ action: 'deny', ruleName: 'database-deny-node' })

    // The explicit request mode is authoritative for the project loader; a
    // repository rule must not load when the caller selected instructions-only.
    fs.writeFileSync(path.join(root, '.ae', 'rules', '20-project-deny.json'), JSON.stringify({ version: 1, rules: [
      { name: 'project-deny-echo', command: 'echo', action: 'deny', priority: 1 },
    ] }), 'utf8')
    const ignored = await policyEngine.evaluate({ command: 'echo', args: ['ok'], tenantId, sessionId, workspaceRoot: root, projectConfigMode: 'instructions-only', securityMode: 'standard' })
    expect(ignored.action).toBe('allow')
  })

  it('explains the final action, every matching source and hard boundaries without auditing the probe', async () => {
    const file = path.join(root, '.ae', 'rules', '10-project.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [
      { name: 'deny-node-version', command: 'node', argPattern: '^--version$', action: 'deny', priority: 1 },
      { name: 'allow-node-version', command: 'node', argPattern: '^--version$', action: 'allow', priority: 50 },
    ] }), 'utf8')
    const result = await policyEngine.check({ command: 'node', args: ['--version'], tenantId, sessionId, workspaceRoot: root, projectConfigMode: 'trusted' })
    expect(result).toMatchObject({
      command: 'node',
      args: ['--version'],
      securityMode: 'safe',
      decision: { action: 'deny', ruleName: 'project:deny-node-version' },
    })
    expect(result.matchedRules[0]).toMatchObject({ name: 'deny-node-version', effectiveAction: 'deny' })
    expect(result.matchedRules.find(rule => rule.name === 'allow-node-version')).toMatchObject({ effectiveAction: 'allow' })
    expect(result.matchedRules.filter(rule => rule.source === 'project')).toHaveLength(2)
    expect(result.matchedRules.some(rule => rule.source === 'database' && rule.command === 'node')).toBe(true)

    const hard = await policyEngine.check({ command: 'rm', args: ['fixture.txt'], tenantId, sessionId, workspaceRoot: root })
    expect(hard.hardBoundary).toBe('delete-command')
    expect(hard.decision.action).toBe('deny')
  })

  it('enforces a cumulative 512-rule cap across multiple rule files', () => {
    const makeRules = (prefix: string, count: number) => Array.from({ length: count }, (_, idx) => ({
      name: `${prefix}-${idx}`,
      command: 'echo',
      argPattern: `^${prefix}-${idx}$`,
      action: 'ask',
    }))
    fs.writeFileSync(path.join(root, '.ae', 'rules', '01-first.json'), JSON.stringify({ version: 1, rules: makeRules('first', 300) }), 'utf8')
    fs.writeFileSync(path.join(root, '.ae', 'rules', '02-second.json'), JSON.stringify({ version: 1, rules: makeRules('second', 300) }), 'utf8')

    const loaded = loadProjectPolicyRules({ workspaceRoot: root })
    expect(loaded.rules).toHaveLength(512)
    expect(loaded.sources).toHaveLength(2)
    expect(loaded.sources[0].ruleCount).toBe(300)
    expect(loaded.sources[0].warning).toBeUndefined()
    expect(loaded.sources[1].ruleCount).toBe(212)
    expect(loaded.sources[1].warning).toContain('512')
  })
})
