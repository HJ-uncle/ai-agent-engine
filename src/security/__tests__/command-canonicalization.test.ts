import { describe, expect, it } from 'vitest'
import { canonicalizeCommandPrefix, normalizeExecutableName } from '../command-canonicalization.js'
import { approveCommand, isCommandApproved } from '../policy-engine.js'

describe('command-canonicalization', () => {
  it('normalizes executable paths and Windows extensions', () => {
    expect(normalizeExecutableName('C:\\Program Files\\Git\\cmd\\git.exe')).toBe('git')
    expect(normalizeExecutableName('/usr/local/bin/NPX.CMD')).toBe('npx')
    expect(normalizeExecutableName('  vitest.bat  ')).toBe('vitest')
  })

  it('canonicalizes safe read-only, test, and build command prefixes', () => {
    expect(canonicalizeCommandPrefix('git.exe', ['diff', 'src/a.ts'])).toBe('prefix:git:diff')
    expect(canonicalizeCommandPrefix('git', ['status', '--short'])).toBe('prefix:git:status')
    expect(canonicalizeCommandPrefix('npx.cmd', ['vitest', 'run', 'a.test.ts'])).toBe('prefix:npx:vitest:run')
    expect(canonicalizeCommandPrefix('npm', ['run', 'build'])).toBe('prefix:npm:run:build')
    expect(canonicalizeCommandPrefix('npm', ['test'])).toBe('prefix:npm:test')
  })

  it('rejects shell wrappers, metacharacters, and mutating/high-risk commands from prefix reuse', () => {
    expect(canonicalizeCommandPrefix('cmd.exe', ['/c', 'git status'])).toBeNull()
    expect(canonicalizeCommandPrefix('powershell', ['-Command', 'Get-ChildItem'])).toBeNull()
    expect(canonicalizeCommandPrefix('git', ['push', 'origin', 'main'])).toBeNull()
    expect(canonicalizeCommandPrefix('git', ['reset', '--hard'])).toBeNull()
    expect(canonicalizeCommandPrefix('git', ['branch', '-D', 'feat'])).toBeNull()
    expect(canonicalizeCommandPrefix('git', ['diff', 'a.ts; rm -rf /'])).toBeNull()
    expect(canonicalizeCommandPrefix('curl', ['https://example.com'])).toBeNull()
  })

  it('reuses session approval across equivalent safe prefixes without broadening high-risk commands', () => {
    const tenant = 't-canon'
    const session = 's-canon-1'
    approveCommand(tenant, session, 'npx.cmd', ['vitest', 'run', 'src/a.test.ts'])
    expect(isCommandApproved(tenant, session, 'npx', ['vitest', 'run', 'src/b.test.ts'])).toBe(true)
    expect(isCommandApproved(tenant, 's-other', 'npx', ['vitest', 'run', 'src/b.test.ts'])).toBe(false)

    approveCommand(tenant, session, 'git', ['push', 'origin', 'feat-a'])
    expect(isCommandApproved(tenant, session, 'git', ['push', 'origin', 'feat-a'])).toBe(true)
    expect(isCommandApproved(tenant, session, 'git', ['push', 'origin', 'main'])).toBe(false)
  })
})
