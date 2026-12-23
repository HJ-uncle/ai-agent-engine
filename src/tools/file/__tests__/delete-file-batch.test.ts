import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteFileTool } from '../basic.js'
import { computeTrashTimeoutMs, moveManyToSystemTrash, moveToSystemTrash } from '../trash.js'
import type { AgentContext } from '../../../core/agent-context/index.js'
import type { RecordChangeInput } from '../../../storage/changes/index.js'

const { record, records } = vi.hoisted(() => ({
  record: vi.fn(),
  records: [] as RecordChangeInput[],
}))

vi.mock('../../../storage/changes/index.js', () => ({
  ChangeStore: class {
    record = record
  },
}))

vi.mock('../../../workspace/index.js', () => ({
  workspaceManager: {
    resolveSafePath: (ctx: AgentContext, file: string) => {
      const resolved = path.resolve(ctx.cwd!, file)
      const root = path.resolve(ctx.cwd!)
      const rel = path.relative(root, resolved)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Path escapes workspace: ${file}`)
      }
      return resolved
    },
  },
}))

vi.mock('../trash.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../trash.js')>()
  return {
    ...actual,
    moveToSystemTrash: vi.fn(),
    moveManyToSystemTrash: vi.fn(),
  }
})

let root: string
let ctx: AgentContext

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aether-delete-batch-')))
  ctx = {
    tenantId: 'test',
    sessionId: 'session-1',
    cwd: root,
    logger: { warn: vi.fn() },
  } as unknown as AgentContext
  records.length = 0
  record.mockReset().mockImplementation(async (_tenant, input: RecordChangeInput) => {
    records.push(input)
    return { ...input, id: `change-${records.length}`, status: 'pending' }
  })
  vi.mocked(moveToSystemTrash).mockReset().mockImplementation(async (file) => {
    fs.renameSync(file, `${file}.trashed`)
  })
  vi.mocked(moveManyToSystemTrash).mockReset().mockImplementation(async (files) => {
    return files.map((file) => {
      fs.renameSync(file, `${file}.trashed`)
      return { path: file, ok: true }
    })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  const resolved = path.resolve(root)
  const tmpDir = fs.realpathSync.native(os.tmpdir())
  if (path.dirname(resolved) !== tmpDir || !path.basename(resolved).startsWith('aether-delete-batch-')) {
    throw new Error('Unsafe fixture cleanup')
  }
  fs.rmSync(resolved, { recursive: true, force: true })
})

describe('delete_file single & batch support', () => {
  it('keeps single-file path behavior backward compatible', async () => {
    const file = path.join(root, 'single.txt')
    fs.writeFileSync(file, 'hello', 'utf8')

    const result = await deleteFileTool.execute({ path: 'single.txt' }, ctx)
    expect(result.success).toBe(true)
    expect(result.output).toBe('Moved to trash: single.txt')
    expect(result.change).toBeDefined()
    expect(moveToSystemTrash).toHaveBeenCalledTimes(1)
    expect(moveManyToSystemTrash).not.toHaveBeenCalled()
    expect(records).toHaveLength(1)
  })

  it('deletes multiple files in one moveManyToSystemTrash call and records every change', async () => {
    const names = ['a.lock', 'b.lock', '测试 空格\'引号.txt']
    for (const name of names) {
      fs.writeFileSync(path.join(root, name), `content:${name}`, 'utf8')
    }

    const result = await deleteFileTool.execute({ paths: names }, ctx)
    expect(result.success).toBe(true)
    expect(moveManyToSystemTrash).toHaveBeenCalledTimes(1)
    expect(vi.mocked(moveManyToSystemTrash).mock.calls[0][0]).toHaveLength(3)
    expect(result.changes).toHaveLength(3)
    expect(records).toHaveLength(3)
    expect(result.metadata).toMatchObject({
      batch: true,
      batchStatus: 'all_succeeded',
      succeededCount: 3,
      failedCount: 0,
    })
  })

  it('rejects invalid or conflicting arguments before mutating anything', async () => {
    const file = path.join(root, 'keep.txt')
    fs.writeFileSync(file, 'keep', 'utf8')

    expect((await deleteFileTool.execute({}, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ path: 'keep.txt', paths: ['keep.txt'] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: [] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: ['keep.txt', './keep.txt'] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: ['keep.txt', '../outside.txt'] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: Array.from({ length: 201 }, (_, i) => `f-${i}.txt`) }, ctx)).success).toBe(false)

    expect(moveManyToSystemTrash).not.toHaveBeenCalled()
    expect(moveToSystemTrash).not.toHaveBeenCalled()
    expect(fs.existsSync(file)).toBe(true)
  })

  it('handles partial failures (missing file / directory) while deleting valid siblings in one batch', async () => {
    fs.writeFileSync(path.join(root, 'ok1.txt'), '1', 'utf8')
    fs.writeFileSync(path.join(root, 'ok2.txt'), '2', 'utf8')
    fs.mkdirSync(path.join(root, 'subdir'))

    const result = await deleteFileTool.execute({ paths: ['ok1.txt', 'missing.txt', 'subdir', 'ok2.txt'] }, ctx)
    expect(result.success).toBe(false)
    expect(moveManyToSystemTrash).toHaveBeenCalledTimes(1)
    expect(vi.mocked(moveManyToSystemTrash).mock.calls[0][0]).toHaveLength(2)
    expect(result.changes).toHaveLength(2)
    expect(result.metadata).toMatchObject({
      batch: true,
      batchStatus: 'partial_success',
      succeededCount: 2,
      failedCount: 2,
    })
    const parsed = JSON.parse(result.output) as { files: Array<{ path: string; success: boolean; fileMutationApplied?: boolean }> }
    expect(parsed.files.map(item => [item.path, item.success, item.fileMutationApplied])).toEqual([
      ['ok1.txt', true, true],
      ['missing.txt', false, false],
      ['subdir', false, false],
      ['ok2.txt', true, true],
    ])
  })

  it('still records changes for files already moved off disk when batch trash throws mid-way', async () => {
    const f1 = path.join(root, 'gone.txt')
    const f2 = path.join(root, 'stays.txt')
    fs.writeFileSync(f1, '1', 'utf8')
    fs.writeFileSync(f2, '2', 'utf8')

    vi.mocked(moveManyToSystemTrash).mockImplementationOnce(async ([first]) => {
      fs.renameSync(first, `${first}.trashed`)
      throw new Error('Move to recycle bin timed out after 30000ms')
    })

    const result = await deleteFileTool.execute({ paths: ['gone.txt', 'stays.txt'] }, ctx)
    expect(result.success).toBe(false)
    expect(result.changes).toHaveLength(1)
    expect(records).toHaveLength(1)
    expect(result.metadata).toMatchObject({
      batchStatus: 'partial_success',
      succeededCount: 1,
      failedCount: 1,
    })
  })

  it('computes bounded trash timeouts for single and batch operations', () => {
    expect(computeTrashTimeoutMs(1)).toBe(30_000)
    expect(computeTrashTimeoutMs(10)).toBe(30_000)
    expect(computeTrashTimeoutMs(50)).toBe(100_000)
    expect(computeTrashTimeoutMs(200)).toBe(180_000)
    expect(computeTrashTimeoutMs(5, 45_000)).toBe(45_000)
  })

  it.skipIf(process.platform !== 'win32')('moves multiple real files (including spaces, quotes, $, backticks, emoji, CJK) and unlinks directory junctions safely', async () => {
    const actualTrash = await vi.importActual<typeof import('../trash.js')>('../trash.js')
    const realFiles = [
      'a.lock',
      'b.lock',
      'space name.txt',
      "quote's.txt",
      'price-$100`tick.txt',
      '中文文件😀.json',
    ].map(name => path.join(root, name))
    for (const file of realFiles) fs.writeFileSync(file, 'trash-e2e', 'utf8')

    // Junction pointing to a real directory whose contents MUST remain intact.
    const realTargetDir = path.join(root, 'junction-target')
    const protectedFile = path.join(realTargetDir, 'keep-me.txt')
    fs.mkdirSync(realTargetDir, { recursive: true })
    fs.writeFileSync(protectedFile, 'must-survive', 'utf8')
    const junctionPath = path.join(root, 'dir-junction')
    fs.symlinkSync(realTargetDir, junctionPath, 'junction')

    const results = await actualTrash.moveManyToSystemTrash([...realFiles, junctionPath])
    expect(results).toHaveLength(realFiles.length + 1)
    expect(results.every(item => item.ok)).toBe(true)
    expect(realFiles.filter(file => fs.existsSync(file))).toEqual([])
    expect(fs.existsSync(junctionPath)).toBe(false)
    expect(fs.readFileSync(protectedFile, 'utf8')).toBe('must-survive')
  }, 30_000)
})
