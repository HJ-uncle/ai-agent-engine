import { describe, expect, it } from 'vitest'
import { classifySandboxDenial, classifySandboxTimeout, detectWindowsAppContainerPipeHangCommand } from '../denial-classifier.js'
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

describe('detectWindowsAppContainerPipeHangCommand', () => {
  it('detects high-confidence Node/Playwright/Electron pipe-hang invocations', () => {
    expect(detectWindowsAppContainerPipeHangCommand('node', ['--test', 'foo.test.mjs'])).toBe('node --test')
    expect(detectWindowsAppContainerPipeHangCommand('C:\\Program Files\\nodejs\\node.exe', ['--test-reporter=spec', 'foo.test.mjs'])).toBe('node --test')
    expect(detectWindowsAppContainerPipeHangCommand('npx', ['playwright', 'test'])).toBe('npx playwright')
    expect(detectWindowsAppContainerPipeHangCommand('npx.cmd', ['-y', 'electron', '.'])).toBe('npx electron')
    expect(detectWindowsAppContainerPipeHangCommand('playwright', ['test'])).toBe('playwright')
    expect(detectWindowsAppContainerPipeHangCommand('electron.exe', ['.'])).toBe('electron')
    expect(detectWindowsAppContainerPipeHangCommand('pnpm', ['exec', 'playwright', 'test'])).toBe('pnpm exec playwright')
    expect(detectWindowsAppContainerPipeHangCommand('cmd.exe', ['/d', '/s', '/c', 'npx playwright test e2e/notes-ui.spec.ts'])).toBe('cmd /c playwright')
    expect(detectWindowsAppContainerPipeHangCommand('cmd.exe', ['/d', '/s', '/c', 'node --test docs/plugin-api/scripts/notes-search.test.mjs'])).toBe('cmd /c node --test')
  })

  it('avoids false positives on inline code, positional script args, and unrelated commands', () => {
    expect(detectWindowsAppContainerPipeHangCommand('node', ['-e', 'console.log("--test playwright")'])).toBeUndefined()
    expect(detectWindowsAppContainerPipeHangCommand('node', ['script.js', '--test'])).toBeUndefined()
    expect(detectWindowsAppContainerPipeHangCommand('npm', ['run', 'test'])).toBeUndefined()
    expect(detectWindowsAppContainerPipeHangCommand('npm', ['run', 'build'])).toBeUndefined()
    expect(detectWindowsAppContainerPipeHangCommand('cmd.exe', ['/d', '/s', '/c', 'echo playwright'])).toBeUndefined()
    expect(detectWindowsAppContainerPipeHangCommand('git', ['status'])).toBeUndefined()
  })
})

describe('classifySandboxTimeout', () => {
  it('classifies silent timeouts for Node/browser commands under enforced Windows AppContainer', () => {
    for (const [cmd, args] of [
      ['node', ['-e', 'require("child_process").spawn("node", ["-v"])']],
      ['npm', ['run', 'build']],
      ['cmd.exe', ['/d', '/s', '/c', 'npx playwright test']],
    ] as const) {
      const res = classifySandboxTimeout(winWorkspaceWrite, 'timed_out', cmd, args, '   ')
      expect(res, `${cmd} ${args.join(' ')}`).toBeDefined()
      expect(res!.category).toBe('ipc_pipe')
      expect(res!.notice).toContain('[sandbox:blocked category=ipc_pipe')
      expect(res!.notice).toContain('unsandboxed=true')
      expect(res!.notice).toContain('escalationReason')
    }
  })

  it('returns undefined when not AppContainer, not timed_out, has output, or unrelated command', () => {
    expect(classifySandboxTimeout(undefined, 'timed_out', 'node', ['-e', '1'], '')).toBeUndefined()
    expect(classifySandboxTimeout({ ...winWorkspaceWrite, enforced: false }, 'timed_out', 'node', ['-e', '1'], '')).toBeUndefined()
    expect(classifySandboxTimeout({ ...winWorkspaceWrite, mechanism: 'linux-bwrap' }, 'timed_out', 'node', ['-e', '1'], '')).toBeUndefined()
    expect(classifySandboxTimeout(winWorkspaceWrite, 'failed', 'node', ['-e', '1'], '')).toBeUndefined()
    expect(classifySandboxTimeout(winWorkspaceWrite, 'timed_out', 'node', ['-e', '1'], 'partial stdout')).toBeUndefined()
    expect(classifySandboxTimeout(winWorkspaceWrite, 'timed_out', 'powershell', ['-Command', 'Start-Sleep 5'], '')).toBeUndefined()
  })
})
