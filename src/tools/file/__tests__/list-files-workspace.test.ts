import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/index.js'

// Exercise the tool with the actual manager/bindings, without touching a user's workspace.
const base = path.resolve('.e2e-tmp/list-files-workspace')
let dir: string, root: string
let manager: typeof import('../../../workspace/index.js').workspaceManager
let tool: typeof import('../basic.js').listFilesTool
const context = (sessionId: string) => ({ tenantId: 'default', sessionId }) as AgentContext

beforeAll(async () => {
  fs.mkdirSync(base, { recursive: true })
  dir = fs.mkdtempSync(path.join(base, 'fixture-')); root = path.join(dir, 'private')
  vi.stubEnv('WORKSPACE_ROOT', root)
  vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(dir, 'state/bindings.json'))
  vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', dir)
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('DEFAULT_SECURITY_MODE', 'safe')
  ;({ workspaceManager: manager } = await import('../../../workspace/index.js'))
  ;({ listFilesTool: tool } = await import('../basic.js'))
})
afterAll(() => {
  vi.unstubAllEnvs()
  if (dir && path.dirname(dir) === base && path.basename(dir).startsWith('fixture-')) fs.rmSync(dir, { recursive: true, force: true })
})

it('lists a new private workspace like an existing empty directory, without creating it', async () => {
  const ctx = context('work-home-new'), scratch = manager.getScratchDirectory(ctx)
  expect(scratch).toBe(path.join(root, ctx.tenantId, ctx.sessionId))
  const existing = path.join(scratch, 'empty')
  for (const args of [{}, { path: '.' }, { path: scratch, recursive: true, includeSizes: true }]) {
    const result = await tool.execute(args, ctx)
    expect(result, result.output).toMatchObject({ success: true, metadata: { count: 0, truncated: false } })
    expect(result.output).toBe('Directory is empty')
  }
  expect(fs.existsSync(scratch)).toBe(false)
  fs.mkdirSync(existing, { recursive: true })
  expect(await tool.execute({ path: 'empty' }, ctx)).toMatchObject({ success: true, metadata: { count: 0 } })
  fs.writeFileSync(path.join(scratch, 'new-file.txt'), 'hello')
  expect((await tool.execute({ path: '.' }, ctx)).output).toContain('new-file.txt')
})

it('does not lose the selected project listing when its additional private directory is not initialized', async () => {
  const ctx = context('work-home-project'), project = path.join(dir, 'selected')
  fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'README.md'), 'fixture')
  manager.bind(ctx, project)
  const result = await tool.execute({ path: '.' }, ctx)
  expect(result, result.output).toMatchObject({ success: true, metadata: { count: 1, truncated: false } })
  expect(result.output).toContain('README.md')
  expect(fs.existsSync(manager.getScratchDirectory(ctx))).toBe(false)
  fs.renameSync(project, path.join(dir, 'moved-project'))
  expect(await tool.execute({}, ctx)).toMatchObject({ success: false, output: expect.stringContaining('Bound workspace') })
})

it('does not treat missing child directories or non-directories as empty', async () => {
  const ctx = context('work-home-invalid'), scratch = manager.getScratchDirectory(ctx)
  expect(await tool.execute({ path: 'typo' }, ctx)).toMatchObject({ success: false, output: expect.stringContaining('ENOENT'),
    metadata: { code: 'DIRECTORY_NOT_FOUND' } })
  fs.mkdirSync(scratch, { recursive: true }); fs.writeFileSync(path.join(scratch, 'file'), 'not a directory')
  expect((await tool.execute({ path: 'file' }, ctx)).success).toBe(false)
  expect((await tool.execute({ path: '../another-session' }, ctx)).success).toBe(false)
})

it('does not call an unread directory empty when the shared budget stops the listing', async () => {
  const ctx = context('limited'), project = path.join(dir, 'limited-project'), scratch = manager.getScratchDirectory(ctx)
  fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'first.txt'), '')
  fs.mkdirSync(scratch, { recursive: true }); fs.writeFileSync(path.join(scratch, 'second.txt'), '')
  manager.bind(ctx, project)
  const result = await tool.execute({ maxResults: 1 }, ctx)
  expect(result).toMatchObject({ success: true, metadata: { count: 1, truncated: true } })
  expect(result.output).toContain('first.txt'); expect(result.output).toContain('[Listing truncated:')
  expect(result.output).not.toContain('Directory is empty')
})

it('does not hide a missing user-supplied workspace/scratch path', async () => {
  const ctx = { ...context('custom-scratch'), scratchDir: path.join(dir, 'external-missing') }
  expect(await tool.execute({}, ctx)).toMatchObject({ success: false, metadata: { code: 'DIRECTORY_NOT_FOUND' } })
  expect(fs.existsSync(ctx.scratchDir)).toBe(false)
})

it('supports the default private root in authenticated sessions, including standard mode', async () => {
  vi.stubEnv('AUTH_ENABLED', 'true'); vi.stubEnv('DEFAULT_SECURITY_MODE', 'standard')
  try {
    const ctx = context('authenticated-home')
    expect(await tool.execute({}, ctx)).toMatchObject({ success: true, metadata: { count: 0, truncated: false } })
    expect(fs.existsSync(manager.getScratchDirectory(ctx))).toBe(false)
  } finally {
    vi.stubEnv('AUTH_ENABLED', 'false'); vi.stubEnv('DEFAULT_SECURITY_MODE', 'safe')
  }
})

it('never reports an empty result after cancellation or a workspace switch during the read', async () => {
  const ctx = context('in-flight'), controller = new AbortController()
  const pending = tool.execute({}, { ...ctx, signal: controller.signal })
  controller.abort(new Error('cancelled during listing'))
  expect(await pending).toMatchObject({ success: false, output: 'cancelled during listing' })

  const project = path.join(dir, 'new-selection'); fs.mkdirSync(project)
  const previous = tool.execute({}, ctx)
  manager.bind(ctx, project)
  expect(await previous).toMatchObject({ success: false, output: expect.stringContaining('binding changed') })
})

it('preserves permission errors on the private root and a missing descendant during recursion', async () => {
  const ctx = context('read-errors'), scratch = manager.getScratchDirectory(ctx)
  // Portable fault injection: chmod does not remove directory access on Windows or as root.
  const listing = vi.spyOn(await import('../bounded-listing.js'), 'listDirectoryEntries')
  try {
    for (const [code, entry, expected] of [['EACCES', scratch, 'PERMISSION_DENIED'], ['ENOENT', path.join(scratch, 'vanished'), 'DIRECTORY_NOT_FOUND']] as const) {
      listing.mockRejectedValueOnce(Object.assign(new Error(`${code}: ${entry}`), { code, syscall: 'opendir', path: entry }))
      expect(await tool.execute({ recursive: true }, ctx)).toMatchObject({ success: false, error: expected, output: `${code}: ${entry}`, metadata: { code: expected } })
    }
    listing.mockRejectedValueOnce(Object.assign(new Error('EIO: synthetic'), { code: 'EIO' }))
    expect(await tool.execute({ recursive: true }, ctx)).toMatchObject({ success: false, error: 'LIST_FILES_FAILED', metadata: { code: 'LIST_FILES_FAILED' } })
  } finally { listing.mockRestore() }
})

it('labels each workspace root when listing multiple roots by default', async () => {
  const ctx = context('multi-root'), project = path.join(dir, 'multi-project'), scratch = manager.getScratchDirectory(ctx)
  fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'public.txt'), '')
  fs.mkdirSync(scratch, { recursive: true }); fs.writeFileSync(path.join(scratch, 'private.txt'), '')
  manager.bind(ctx, project)
  const result = await tool.execute({}, ctx)
  expect(result.success, result.output).toBe(true)
  expect(result.output).toContain('public.txt')
  expect(result.output).toContain('private.txt')
  expect(result.output).toContain(project + ':')
  expect(result.output).toContain(scratch + ':')
})
