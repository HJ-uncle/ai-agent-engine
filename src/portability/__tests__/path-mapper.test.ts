import { describe, expect, it } from 'vitest'
import path from 'node:path'
import {
  TOKEN_SCRATCH,
  TOKEN_WORKSPACE,
  detectCaseCollisions,
  fromPortablePath,
  rewriteAttachmentSessionLinks,
  toPortablePath,
  validateSafeArchiveEntryPath,
} from '../path-mapper.js'

describe('portability path-mapper', () => {
  it('tokenizes and restores workspace, scratch, and child scratch paths with longest-prefix priority', () => {
    const wsRoot = path.resolve('/tmp/aether-project')
    const scratchRoot = path.resolve('/tmp/aether-state/ws/default/sess-1')
    const childScratch = path.resolve('/tmp/aether-state/ws/default/sess-1/sub/child-a')
    const roots = {
      workspaceRoot: wsRoot,
      scratchRoot,
      childScratchRoots: new Map([['child-a', childScratch]]),
    }

    const p1 = toPortablePath(path.join(wsRoot, 'src', 'app.ts'), roots)
    const p2 = toPortablePath(path.join(scratchRoot, '.ae', 'attachments', 'a.png'), roots)
    const p3 = toPortablePath(path.join(childScratch, 'notes.md'), roots)

    expect(p1).toBe(`${TOKEN_WORKSPACE}/src/app.ts`)
    expect(p2).toBe(`${TOKEN_SCRATCH}/.ae/attachments/a.png`)
    expect(p3).toBe('${CHILD_SCRATCH:child-a}/notes.md')

    const destWs = path.resolve('/srv/target-project')
    const destScratch = path.resolve('/srv/state/default/sess-2')
    const destChild = path.resolve('/srv/state/default/subagent-new')
    const targetRoots = {
      workspaceRoot: destWs,
      scratchRoot: destScratch,
      childScratchRoots: new Map([['subagent-new', destChild]]),
    }
    const idMap = new Map([['child-a', 'subagent-new']])

    expect(fromPortablePath(p1, targetRoots, idMap).toLowerCase()).toBe(path.join(destWs, 'src', 'app.ts').toLowerCase())
    expect(fromPortablePath(p2, targetRoots, idMap).toLowerCase()).toBe(path.join(destScratch, '.ae', 'attachments', 'a.png').toLowerCase())
    expect(fromPortablePath(p3, targetRoots, idMap).toLowerCase()).toBe(path.join(destChild, 'notes.md').toLowerCase())
  })

  it('blocks path traversal escaping resolved roots', () => {
    const targetRoots = { workspaceRoot: path.resolve('/srv/target-project') }
    expect(() => fromPortablePath('${WS}/../../etc/passwd', targetRoots)).toThrow(/Unsafe path traversal/i)
  })

  it('validates safe archive entry paths and rejects Zip Slip / illegal paths', () => {
    expect(validateSafeArchiveEntryPath('engine/history.jsonl')).toBe('engine/history.jsonl')
    expect(validateSafeArchiveEntryPath('workspace/project/src/index.ts')).toBe('workspace/project/src/index.ts')

    expect(() => validateSafeArchiveEntryPath('../escape.txt')).toThrow(/unsafe segment/i)
    expect(() => validateSafeArchiveEntryPath('/etc/passwd')).toThrow(/relative POSIX path/i)
    expect(() => validateSafeArchiveEntryPath('C:/Windows/win.ini')).toThrow(/relative POSIX path/i)
    expect(() => validateSafeArchiveEntryPath('foo\\bar.txt')).toThrow(/illegal characters/i)
    expect(() => validateSafeArchiveEntryPath('a\0b.txt')).toThrow(/illegal characters/i)
  })

  it('detects case-insensitive filename collisions', () => {
    const collisions = detectCaseCollisions([
      'workspace/project/README.md',
      'workspace/project/Readme.md',
      'workspace/project/src/app.ts',
    ])
    expect(collisions).toHaveLength(1)
    expect(collisions[0].paths).toEqual(['workspace/project/README.md', 'workspace/project/Readme.md'])
  })

  it('rewrites embedded attachment download links when sessionId changes', () => {
    const input = {
      content: 'See [img](/api/v1/workspace/file/download?sessionId=old-sess&path=.ae%2Fattachments%2Fa.png)',
    }
    const rewritten = rewriteAttachmentSessionLinks(input, 'old-sess', 'new-sess')
    expect(rewritten.content).toContain('sessionId=new-sess&path=')
  })
})
