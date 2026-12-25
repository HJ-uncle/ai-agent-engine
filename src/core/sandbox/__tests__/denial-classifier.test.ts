import { describe, expect, it } from 'vitest'
import { classifySandboxDenial } from '../denial-classifier.js'
import type { CommandSandboxStatus } from '../../command-jobs/types.js'

const winWorkspaceWrite: CommandSandboxStatus = {
  requestedMode: 'workspace-write',
  effectiveMode: 'workspace-write',
  fsMode: 'workspace-write',
  networkMode: 'none',
  enforced: true,
  mechanism: 'windows-appcontainer',
  networkIsolated: true,
}

const winReadOnly: CommandSandboxStatus = {
  requestedMode: 'read-only',
  effectiveMode: 'read-only',
  fsMode: 'read-only',
  networkMode: 'none',
  enforced: true,
  mechanism: 'windows-appcontainer',
  networkIsolated: true,
}

describe('classifySandboxDenial', () => {
  it('returns undefined when sandbox is not enforced, exitCode is 0, or stderr has no kernel denial signal', () => {
    expect(classifySandboxDenial(undefined, 1, 'EACCES: permission denied')).toBeUndefined()
    expect(classifySandboxDenial({ ...winWorkspaceWrite, enforced: false }, 1, 'EACCES: permission denied')).toBeUndefined()
    expect(classifySandboxDenial(winWorkspaceWrite, 0, 'EACCES: permission denied')).toBeUndefined()
    expect(classifySandboxDenial(winWorkspaceWrite, 1, '')).toBeUndefined()
    expect(classifySandboxDenial(winWorkspaceWrite, 1, 'ReferenceError: foo is not defined\n  at index.js:1:1')).toBeUndefined()
  })

  it('classifies network denials under isolated or proxy-blocked sandboxes', () => {
    for (const stderr of [
      'Error: connect ENETUNREACH 223.5.5.5:53',
      'Error: connect WSAEACCES 1.1.1.1:443',
      'curl: (6) Could not resolve host: registry.npmjs.org',
      'npm ERR! network getaddrinfo EAI_AGAIN registry.npmjs.org',
      'HTTP/1.1 403 Forbidden\nBlocked by Aether sandbox network policy',
      'Error: connect ECONNREFUSED 127.0.0.1:8080',
    ]) {
      const res = classifySandboxDenial(winWorkspaceWrite, 1, stderr)
      expect(res, stderr).toBeDefined()
      expect(res!.category).toBe('network')
      expect(res!.notice).toContain('[sandbox:blocked category=network')
      expect(res!.notice).toContain('unsandboxed=true')
      expect(res!.notice).toContain('escalationReason')
    }
  })

  it('classifies filesystem write denials (EROFS, mkdir/unlink/lock EACCES, read-only generic EACCES)', () => {
    for (const [sbx, stderr] of [
      [winWorkspaceWrite, "Error: EROFS: read-only file system, open '/etc/hosts'"],
      [winWorkspaceWrite, "Error: EACCES: permission denied, mkdir 'C:\\outside\\dir'"],
      [winReadOnly, "fatal: Unable to create '/repo/.git/index.lock': Permission denied"],
      [winReadOnly, 'Access is denied.'],
    ] as const) {
      const res = classifySandboxDenial(sbx, 1, stderr)
      expect(res, stderr).toBeDefined()
      expect(res!.category).toBe('fs_write')
      expect(res!.notice).toContain('[sandbox:blocked category=fs_write')
      expect(res!.notice).toContain('unsandboxed=true')
    }
  })

  it('classifies filesystem read denials (scandir/readdir/cannot open directory/workspace-write host read EACCES)', () => {
    for (const stderr of [
      "Error: EACCES: permission denied, scandir 'C:\\Users\\alice\\.ssh'",
      "ls: cannot open directory '/root': Permission denied",
      "PermissionError: [Errno 13] Permission denied: listdir '/etc/shadow'",
      "Error: EACCES: permission denied, open 'C:\\Users\\alice\\.aws\\credentials'",
    ]) {
      const res = classifySandboxDenial(winWorkspaceWrite, 1, stderr)
      expect(res, stderr).toBeDefined()
      expect(res!.category).toBe('fs_read')
      expect(res!.notice).toContain('[sandbox:blocked category=fs_read')
      expect(res!.notice).toContain('escalationReason')
    }
  })
})
