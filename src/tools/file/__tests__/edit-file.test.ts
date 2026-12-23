import fs from 'node:fs'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../../../storage/sqlite/db.js'
import { ChangeStore } from '../../../storage/changes/index.js'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import { hashFileContent, withFileLocks } from '../../../shared/file-version.js'
import { editFileTool } from '../edit-file.js'
import { readFileTool, writeFileTool } from '../super-file-tool.js'
import { MAX_FILE_SIZE } from '../constants.js'
import { MAX_CHANGE_CONTENT_BYTES } from '../change-recorder.js'

const fixtureRoot = path.resolve('.e2e-tmp', 'edit-file')

let root: string
let db: Client
let ctx: AgentContext
let store: ChangeStore
beforeEach(() => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  root = fs.mkdtempSync(path.join(fixtureRoot, 'aether-d6-edit-'))
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('DATA_DIR', path.join(root, 'agent.db'))
  db = createClient({ url: 'file::memory:' })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  store = new ChangeStore()
  ctx = { tenantId: 'd6-tenant', sessionId: path.basename(root), rootSessionId: path.basename(root), rootRunId: 'root-run', turnId: 'root-turn',
    workspacePaths: [root], projectRoot: root, cwd: root, scratchDir: path.join(root, 'scratch'),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as AgentContext
  setSecurityMode(ctx.tenantId, ctx.sessionId, 'safe')
})

afterEach(() => {
  clearSecurityMode(ctx.tenantId, ctx.sessionId)
  db.close()
  vi.restoreAllMocks()
  if (path.dirname(root) !== fixtureRoot || !path.basename(root).startsWith('aether-d6-edit-')) throw new Error('Unsafe fixture path')
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
  vi.unstubAllEnvs()
})

function seed(content: string | Buffer = 'alpha=1\r\nbeta=2\r\n', name = 'file.txt') {
  const file = path.join(root, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return { file, expectedHash: hashFileContent(Buffer.from(content)) }
}

it('persists each edit call but does not assign a combined net diff to the last call', async () => {
  const { file } = seed('one')
  for (const [oldText, newText] of [['one', 'two'], ['two', 'three']]) {
    const result = await editFileTool.execute({ path: file, expectedHash: hashFileContent(oldText), edits: [{ oldText, newText }] },
      { ...ctx, currentToolCallId: `edit-${newText}` })
    expect(result).toMatchObject({ success: true, change: { toolCallId: `edit-${newText}` } })
    const [net] = await store.listNet(ctx.tenantId, ctx.sessionId)
    expect(net.toolCallId).toBe(newText === 'two' ? 'edit-two' : undefined)
  }
  const history = await new ChangeStore().list(ctx.tenantId, ctx.sessionId)
  expect(history.map(change => change.toolCallId).sort()).toEqual(['edit-three', 'edit-two'])
})

function batchItem([name, content, replacement]: [string, string, string]) {
  const { file, expectedHash } = seed(content, name)
  return { path: file, expectedHash, edits: [{ oldText: 'alpha', newText: replacement }] }
}

describe('batch exact edit', () => {
  it('advertises both mutually exclusive argument shapes', () => {
    expect(editFileTool.parameters).toMatchObject({
      additionalProperties: false,
      properties: { files: { minItems: 1, maxItems: 16, items: { required: ['path', 'expectedHash', 'edits'] } } },
      oneOf: [
        { required: ['path', 'expectedHash', 'edits'], not: { required: ['files'] } },
        { required: ['files'], not: { anyOf: [{ required: ['path'] }, { required: ['expectedHash'] }, { required: ['edits'] }] } },
      ],
    })
  })

  it('writes in request order, preserves exact bytes, and returns measured versions and change records', async () => {
    const first = batchItem(['z.txt', '\uFEFFalpha\r\n', '新✨'])
    const unchanged = batchItem(['a.txt', 'alpha', 'alpha'])
    const last = batchItem(['b.txt', 'alpha\n', 'beta'])
    const result = await editFileTool.execute({ files: [first, unchanged, last] }, ctx)
    const expected = ['\uFEFF新✨\r\n', 'alpha', 'beta\n']
    const rows = [first, unchanged, last].map((item, i) => ({
      path: fs.realpathSync.native(item.path), success: true, error: null,
      output: { expectedHash: hashFileContent(expected[i]), sha256: hashFileContent(expected[i]).slice(7),
        requestedHash: item.expectedHash, fileMutationApplied: i !== 1 },
    }))
    expect(result.success).toBe(true)
    expect(JSON.parse(result.output)).toMatchObject({ batch: true, batchStatus: 'all_succeeded', preflightFailed: false,
      succeededCount: 3, failedCount: 0, files: rows })
    expect(result.metadata).toMatchObject({ files: rows, fileMutationApplied: true })
    expect(result.changes?.map(change => change.newHash)).toEqual([hashFileContent(expected[0]), hashFileContent(expected[2])])
    expect([first, unchanged, last].map(item => fs.readFileSync(item.path))).toEqual(expected.map(text => Buffer.from(text)))
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(2)
  })

  it.each(['path', 'expectedHash', 'edits'])('rejects mixed top-level %s without writing', async field => {
    const item = batchItem(['file.txt', 'alpha', 'beta'])
    expect(await editFileTool.execute({ files: [item], [field]: undefined }, ctx)).toMatchObject({ success: false, error: 'EDIT_INVALID_ARGUMENTS' })
    expect(fs.readFileSync(item.path, 'utf8')).toBe('alpha')
  })

  it.each([0, 17])('rejects batches with %s items', async count => {
    const item = batchItem(['file.txt', 'alpha', 'beta'])
    expect(await editFileTool.execute({ files: Array.from({ length: count }, () => item) }, ctx)).toMatchObject({ success: false, error: 'EDIT_INVALID_ARGUMENTS' })
    expect(fs.readFileSync(item.path, 'utf8')).toBe('alpha')
  })

  it('accepts the maximum of 16 independent files', async () => {
    const files = Array.from({ length: 16 }, (_, index) => batchItem([`${index}.txt`, 'alpha', 'alpha']))
    const result = await editFileTool.execute({ files }, ctx)
    expect(result.success, result.output).toBe(true)
    expect(JSON.parse(result.output)).toMatchObject({ succeededCount: 16, failedCount: 0 })
  })

  it('rejects a batch before writing when every receipt cannot fit', async () => {
    vi.stubEnv('TOOL_OUTPUT_MAX_CHARS', '256')
    vi.stubEnv('OSM_MODE', 'off')
    const files = [batchItem(['first.txt', 'alpha', 'first']), batchItem(['second.txt', 'alpha', 'second'])]
    expect(await editFileTool.execute({ files }, ctx)).toMatchObject({ success: false, error: 'FILE_BATCH_OUTPUT_BUDGET' })
    expect(files.map(file => fs.readFileSync(file.path, 'utf8'))).toEqual(['alpha', 'alpha'])
  })

  it.each(['duplicate', 'junction', 'hard link'])('rejects a %s target before writing any file', async kind => {
    const independent = batchItem(['independent.txt', 'alpha', 'would change'])
    const item = batchItem(['real/file.txt', 'alpha', 'beta'])
    let alias = item.path
    if (kind === 'junction') {
      const directory = path.join(root, 'alias')
      fs.symlinkSync(path.dirname(item.path), directory, process.platform === 'win32' ? 'junction' : 'dir')
      alias = path.join(directory, 'file.txt')
    } else if (kind === 'hard link') {
      alias = path.join(root, 'linked.txt')
      fs.linkSync(item.path, alias)
    }
    const result = await editFileTool.execute({ files: [independent, item, { ...item, path: alias }] }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_BATCH_PREFLIGHT_FAILED' })
    expect(JSON.parse(result.output)).toMatchObject({ preflightFailed: true, succeededCount: 0, failedCount: 3, files: [
      { error: 'EDIT_BATCH_NOT_EXECUTED' }, { error: 'FILE_BATCH_TARGET_CONFLICT' }, { error: 'FILE_BATCH_TARGET_CONFLICT' },
    ] })
    expect([independent.path, item.path, alias].map(file => fs.readFileSync(file, 'utf8'))).toEqual(['alpha', 'alpha', 'alpha'])
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toEqual([])
  })

  it('applies valid independent files even when sibling items have version or match conflicts', async () => {
    const first = batchItem(['valid-first.txt', 'alpha', 'beta'])
    const stale = batchItem(['stale.txt', 'alpha', 'beta'])
    const noMatch = batchItem(['no-match.txt', 'different', 'beta'])
    const last = batchItem(['valid-last.txt', 'alpha', 'gamma'])
    fs.writeFileSync(stale.path, 'alpha plus external change')
    const actualHash = hashFileContent('alpha plus external change')
    const result = await editFileTool.execute({ files: [first, stale, noMatch, last] }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_BATCH_FAILED', metadata: { fileMutationApplied: true } })
    expect(JSON.parse(result.output)).toMatchObject({
      batchStatus: 'partial_success',
      preflightFailed: false,
      succeededCount: 2,
      failedCount: 2,
      files: [
        { success: true, error: null, output: { expectedHash: hashFileContent('beta'), fileMutationApplied: true } },
        { success: false, error: 'EDIT_VERSION_CONFLICT', output: { requestedHash: stale.expectedHash, expectedHash: actualHash, sha256: actualHash.slice(7), fileMutationApplied: false } },
        { success: false, error: 'EDIT_NO_MATCH', output: { fileMutationApplied: false } },
        { success: true, error: null, output: { expectedHash: hashFileContent('gamma'), fileMutationApplied: true } },
      ],
    })
    expect(fs.readFileSync(first.path, 'utf8')).toBe('beta')
    expect(fs.readFileSync(stale.path, 'utf8')).toBe('alpha plus external change')
    expect(fs.readFileSync(noMatch.path, 'utf8')).toBe('different')
    expect(fs.readFileSync(last.path, 'utf8')).toBe('gamma')
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(2)
  })

  it('aborts the entire batch before writing when any target escapes the workspace', async () => {
    const valid = batchItem(['inside.txt', 'alpha', 'beta'])
    const escaped = { path: path.resolve(root, '..', 'outside.txt'), expectedHash: valid.expectedHash, edits: [{ oldText: 'alpha', newText: 'beta' }] }
    const result = await editFileTool.execute({ files: [valid, escaped] }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_BATCH_PREFLIGHT_FAILED' })
    expect(JSON.parse(result.output)).toMatchObject({
      batchStatus: 'all_failed',
      preflightFailed: true,
      succeededCount: 0,
      failedCount: 2,
      files: [
        { success: false, error: 'EDIT_BATCH_NOT_EXECUTED', output: { fileMutationApplied: false } },
        { success: false, output: { fileMutationApplied: false } },
      ],
    })
    expect(fs.readFileSync(valid.path, 'utf8')).toBe('alpha')
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toEqual([])
  })

  it('reports partial runtime failure, rechecks versions, then executes remaining independent items', async () => {
    const first = batchItem(['first.txt', 'alpha', 'first'])
    const second = batchItem(['second.txt', 'alpha', 'second'])
    const third = batchItem(['third.txt', 'alpha', 'third'])
    const actual = 'external write after preflight'
    const originalRecord = ChangeStore.prototype.record
    vi.spyOn(ChangeStore.prototype, 'record').mockImplementationOnce(function (this: ChangeStore, ...args) {
      fs.writeFileSync(second.path, actual)
      return originalRecord.apply(this, args)
    })
    const result = await editFileTool.execute({ files: [first, second, third] }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_BATCH_FAILED', metadata: { fileMutationApplied: true } })
    expect(JSON.parse(result.output)).toMatchObject({ batchStatus: 'partial_success', preflightFailed: false,
      succeededCount: 2, failedCount: 1, files: [{ success: true }, { success: false, error: 'EDIT_VERSION_CONFLICT',
        output: { expectedHash: hashFileContent(actual), sha256: hashFileContent(actual).slice(7) } }, { success: true }] })
    expect([first.path, second.path, third.path].map(file => fs.readFileSync(file, 'utf8'))).toEqual(['first', actual, 'third'])
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(2)
  })
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('binary PowerPoint read guidance', () => {
  it.each([true, false])('keeps ZIP bytes out of text context with inspector availability %s', async available => {
    const bytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0]), Buffer.from('raw ZIP body must not be returned')])
    const { file, expectedHash } = seed(bytes, 'handoff.pptx')
    const tools = { has: (name: string) => available && name === 'office_inspect', execute: vi.fn() }
    const context = { ...ctx, tools } as unknown as AgentContext
    for (const mode of ['auto', 'summary', 'full']) {
      // full rejects explicit ranges before reaching the format reader (FULL_READ_RANGE_CONFLICT).
      const range = mode === 'full' ? {} : { start_line: 24, end_line: 160 }
      const result = await readFileTool.execute({ path: file, mode, ...range }, context)
      expect(result).toMatchObject({ success: false, error: 'FORMAT_READER_REQUIRED', metadata: { expectedHash, fileMutationApplied: false } })
      const observation = JSON.parse(result.output)
        expect(observation).toMatchObject({ path: fs.realpathSync.native(file), expectedHash, code: 'FORMAT_READER_REQUIRED' })
      expect(observation).not.toHaveProperty('contentOffset')
      expect(observation).not.toHaveProperty('content')
      expect(result.output).not.toContain('raw ZIP body must not be returned')
      expect(result.metadata?.suggestedTool).toBe(available ? 'office_inspect' : undefined)
      expect(result.output.length).toBeLessThan(1200)
    }
    expect(tools.execute).not.toHaveBeenCalled()
    expect(fs.readFileSync(file)).toEqual(bytes)
    expect(await readFileTool.execute({ path: file, mode: 'exact' }, context)).toMatchObject({ success: false,
      output: expect.stringContaining('Exact reading requires a valid UTF-8 text file') })
  })
})

describe('D6 exact text edits with full byte versions', () => {
  it.each([
    { name: 'LF with final newline', original: 'alpha\nbeta\nend\n', ending: 'LF', bom: false },
    { name: 'CRLF with BOM and Unicode', original: '\uFEFF标题😀\r\nbeta\r\n末尾\r\n', ending: 'CRLF', bom: true },
    { name: 'CR with final newline', original: 'alpha\rbeta\rend\r', ending: 'CR', bom: false },
    { name: 'no final newline', original: 'alpha\nbeta\nend', ending: 'none', bom: false },
    { name: 'mixed endings', original: 'alpha\r\nbeta\rend\n', ending: 'LF', bom: false },
  ])('copies edited $name bytes and reports the same complete SHA-256 without a shell', async ({ original, ending, bom }) => {
    const { file } = seed(original, 'input.txt')
    const source = JSON.parse((await readFileTool.execute({ path: file, mode: 'exact' }, ctx)).output)
    expect(source).toMatchObject({ content: original, contentIsComplete: true, byteLength: Buffer.byteLength(original), trailingLineEnding: ending, utf8Bom: bom })
    const edited = await editFileTool.execute({ path: file, expectedHash: source.expectedHash, edits: [{ oldText: 'beta', newText: 'gamma' }] }, ctx)
    expect(edited.success).toBe(true)
    const modified = JSON.parse((await readFileTool.execute({ path: file, mode: 'exact' }, ctx)).output)
    const output = path.join(root, 'output.txt')
    const copied = await writeFileTool.execute({ path: output, expectedHash: 'missing', createOnly: true, data: modified.content }, ctx)
    expect(copied.success).toBe(true)
    const expected = Buffer.from(original.replace('beta', 'gamma'))
    expect(fs.readFileSync(file)).toEqual(expected)
    expect(fs.readFileSync(output)).toEqual(expected)
    const copy = JSON.parse((await readFileTool.execute({ path: output, mode: 'exact' }, ctx)).output)
    expect(copy).toMatchObject({ expectedHash: hashFileContent(expected), sha256: modified.sha256, byteLength: expected.byteLength, contentIsComplete: true, trailingLineEnding: ending, utf8Bom: bom })
    expect(copy.expectedHash).toBe(modified.expectedHash)
    expect(copied.output).toContain(`sha256: ${copy.sha256}`)
    expect(edited.output).toContain(`sha256: ${copy.sha256}`)
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(2)
  })

  it('makes a missing trailing newline visible in the byte/hash receipt and permits versioned correction', async () => {
    const { file } = seed('alpha\ngamma\nend\n', 'input.txt')
    const source = JSON.parse((await readFileTool.execute({ path: file, mode: 'exact' }, ctx)).output)
    const output = path.join(root, 'output.txt')
    const incomplete = await writeFileTool.execute({ path: output, data: source.content.trimEnd() }, ctx)
    const copy = JSON.parse((await readFileTool.execute({ path: output, mode: 'exact' }, ctx)).output)
    expect(copy).toMatchObject({ byteLength: source.byteLength - 1, trailingLineEnding: 'none' })
    expect(copy.expectedHash).not.toBe(source.expectedHash)
    expect(copy.sha256).not.toBe(source.sha256)
    expect(incomplete.output).toContain(`sha256: ${copy.sha256}`)
    const fixed = await writeFileTool.execute({ path: output, expectedHash: copy.expectedHash, data: source.content }, ctx)
    expect(fixed).toMatchObject({ success: true, metadata: { expectedHash: source.expectedHash } })
    expect(fs.readFileSync(output)).toEqual(fs.readFileSync(file))
  })

  it('distinguishes a partial exact page from whole-file hash and newline metadata', async () => {
    const { file, expectedHash } = seed('\uFEFFfirst\r\nsecond\r\nthird', 'input.txt')
    const page = JSON.parse((await readFileTool.execute({ path: file, mode: 'exact', start_line: 2, end_line: 2 }, ctx)).output)
    expect(page).toMatchObject({ content: 'second\r\n', contentIsComplete: false, expectedHash, byteLength: fs.statSync(file).size, trailingLineEnding: 'none', utf8Bom: true })
    expect(`sha256:${page.sha256}`).toBe(expectedHash)
    expect(`sha256:${page.sha256}`).not.toBe(hashFileContent(page.content))
  })

  it('chains write and edits using the model-visible versions without a redundant read', async () => {
    const file = path.join(root, '.ae', 'tmp', 'test-gomoku.mjs')
    const content = '\uFEFFconst 标题 = "旧😀";\r\nconst value = 1;\r\n'
    const written = await writeFileTool.execute({ path: file, data: content }, ctx)
    expect(written.success).toBe(true)
    const version = written.output.match(/^expectedHash: (sha256:[a-f0-9]{64})$/m)?.[1]
    expect(version).toBe(hashFileContent(fs.readFileSync(file)))
    expect(written.metadata).toMatchObject({ path: fs.realpathSync.native(file), expectedHash: version, fileMutationApplied: true })

    const edited = await editFileTool.execute({ path: file, expectedHash: version,
      edits: [{ oldText: '"旧😀"', newText: '"新✨"' }] }, ctx)
    expect(edited.success).toBe(true)
    const nextVersion = edited.output.match(/^expectedHash: (sha256:[a-f0-9]{64})$/m)?.[1]
    expect(nextVersion).toBe(hashFileContent(fs.readFileSync(file)))
    expect(edited.metadata).toMatchObject({ path: fs.realpathSync.native(file), expectedHash: nextVersion })
    expect(nextVersion).not.toBe(version)

    const second = await editFileTool.execute({ path: file, expectedHash: nextVersion,
      edits: [{ oldText: 'value = 1', newText: 'value = 2' }] }, ctx)
    expect(second.success).toBe(true)
    expect(fs.readFileSync(file)).toEqual(Buffer.from('\uFEFFconst 标题 = "新✨";\r\nconst value = 2;\r\n'))
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(3)
  })

  it('returns the actual formatted file version rather than hashing write input', async () => {
    const file = path.join(root, 'settings.json')
    const data = { title: '标题', value: 1 }
    const written = await writeFileTool.execute({ path: file, data }, ctx)
    expect(written.success).toBe(true)
    const actual = fs.readFileSync(file)
    expect(actual.toString('utf8')).toBe(JSON.stringify(data, null, 2))
    const version = written.output.match(/^expectedHash: (sha256:[a-f0-9]{64})$/m)?.[1]
    expect(version).toBe(hashFileContent(actual))
    expect(version).not.toBe(hashFileContent(JSON.stringify(data)))
    expect(written.change).toMatchObject({ newHash: version })
    const edited = await editFileTool.execute({ path: file, expectedHash: version,
      edits: [{ oldText: '"value": 1', newText: '"value": 2' }] }, ctx)
    expect(edited.success).toBe(true)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ title: '标题', value: 2 })
  })

  it('rejects external changes after write even if the expected replacement still matches', async () => {
    const file = path.join(root, 'versioned.mjs')
    const written = await writeFileTool.execute({ path: file, data: 'const value = 1;\n// original\n' }, ctx)
    expect(written.success).toBe(true)
    const expectedHash = written.output.match(/^expectedHash: (sha256:[a-f0-9]{64})$/m)?.[1]
    fs.writeFileSync(file, 'const value = 1;\n// user changes\n')
    const edited = await editFileTool.execute({ path: file, expectedHash,
      edits: [{ oldText: 'value = 1', newText: 'value = 2' }] }, ctx)
    expect(edited).toMatchObject({ success: false, error: 'EDIT_VERSION_CONFLICT',
      metadata: { expectedHash, fileMutationApplied: false } })
    expect(fs.readFileSync(file, 'utf8')).toBe('const value = 1;\n// user changes\n')
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(1)
  })

  it('still rejects incorrect original text with a current write version', async () => {
    const file = path.join(root, 'exact.mjs')
    const written = await writeFileTool.execute({ path: file, data: 'const value = 1;\n' }, ctx)
    expect(written.success).toBe(true)
    const expectedHash = written.output.match(/^expectedHash: (sha256:[a-f0-9]{64})$/m)?.[1]
    const edited = await editFileTool.execute({ path: file, expectedHash,
      edits: [{ oldText: 'const value = 999;', newText: 'const value = 2;' }] }, ctx)
    expect(edited).toMatchObject({ success: false, error: 'EDIT_NO_MATCH', metadata: { fileMutationApplied: false } })
    expect(fs.readFileSync(file, 'utf8')).toBe('const value = 1;\n')
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(1)
  })

  it('edits JSON without formatting and records the root identity and exact bytes for successful rollback', async () => {
    const original = '{ "保留":  "值", "target": 1 }\r\n'
    const { file, expectedHash } = seed(original, 'settings.json')
    const result = await editFileTool.execute({ path: file, expectedHash, edits: [{ oldText: '"target": 1', newText: '"target": 2' }] }, ctx)
    const modified = '{ "保留":  "值", "target": 2 }\r\n'
    expect(result.success).toBe(true)
    expect(fs.readFileSync(file)).toEqual(Buffer.from(modified))
    expect(result.change).toMatchObject({ sessionId: ctx.sessionId, runId: 'root-run', turnId: 'root-turn',
      oldContent: original, newContent: modified, oldHash: expectedHash, newHash: hashFileContent(modified), truncated: false })
    const rollback = await store.revertBatch(ctx.tenantId, { sessionId: ctx.sessionId, ids: [String(result.change!.id)] })
    expect(rollback).toMatchObject({ total: 1, reverted: 1, conflicts: 0, failed: 0 })
    expect(fs.readFileSync(file)).toEqual(Buffer.from(original))
  })

  it('locates multiple replacements against the same original text rather than cascading new matches', async () => {
    const { file, expectedHash } = seed()
    const result = await editFileTool.execute({ path: file, expectedHash, edits: [
      { oldText: 'beta', newText: 'alpha' }, { oldText: 'alpha', newText: 'beta' },
    ] }, ctx)
    expect(result.success).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe('beta=1\r\nalpha=2\r\n')
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toHaveLength(1)
  })

  it('gets a model-visible hash and exact CRLF/Unicode/BOM text from read_file and preserves all untouched bytes', async () => {
    const original = '\uFEFF标题😀\r\n值=旧\r\n末尾\r\n'
    const { file, expectedHash } = seed(original)
    const read = await readFileTool.execute({ path: file, mode: 'exact' }, ctx)
    expect(read.success).toBe(true)
    const parsed = JSON.parse(read.output)
    expect(parsed).toMatchObject({ expectedHash, encoding: 'utf-8', lineEnding: 'CRLF', utf8Bom: true, content: original })
    const page = await readFileTool.execute({ path: file, mode: 'exact', start_line: 2, end_line: 2 }, ctx)
    expect(JSON.parse(page.output)).toMatchObject({ content: '值=旧\r\n', expectedHash, startLine: 2, endLine: 2 })
    const result = await editFileTool.execute({ path: parsed.path, expectedHash: parsed.expectedHash,
      edits: [{ oldText: '值=旧\r\n', newText: '值=新✨\r\n' }] }, ctx)
    expect(result.success).toBe(true)
    expect(fs.readFileSync(file)).toEqual(Buffer.from('\uFEFF标题😀\r\n值=新✨\r\n末尾\r\n'))
    const numbered = await readFileTool.execute({ path: file }, ctx)
    expect(numbered.output).toContain('   2 | 值=新✨\r')
    expect(numbered.output).toContain('行号和格式化内容不是原文')
    expect(numbered.output).toContain(String(result.change!.newHash))
  })

  it.each([
    { name: 'missing match', content: 'alpha', edits: [{ oldText: 'absent', newText: 'updated' }], code: 'EDIT_NO_MATCH' },
    { name: 'repeated match', content: 'alpha alpha', edits: [{ oldText: 'alpha', newText: 'updated' }], code: 'EDIT_AMBIGUOUS_MATCH' },
    { name: 'overlapping repeated match', content: 'aaa', edits: [{ oldText: 'aa', newText: 'updated' }], code: 'EDIT_AMBIGUOUS_MATCH' },
    { name: 'overlapping edits', content: 'abcdef', edits: [{ oldText: 'abc', newText: 'updated' }, { oldText: 'bcd', newText: 'other' }], code: 'EDIT_OVERLAPPING_MATCHES' },
    { name: 'identical edits', content: 'abcdef', edits: [{ oldText: 'abc', newText: 'first' }, { oldText: 'abc', newText: 'second' }], code: 'EDIT_OVERLAPPING_MATCHES' },
    { name: 'later invalid edit', content: 'alpha beta', edits: [{ oldText: 'alpha', newText: 'would change' }, { oldText: 'missing', newText: 'invalid' }], code: 'EDIT_NO_MATCH' },
    { name: 'empty oldText', content: 'alpha', edits: [{ oldText: '', newText: 'updated' }], code: 'EDIT_INVALID_ARGUMENTS' },
    { name: 'empty edit list', content: 'alpha', edits: [], code: 'EDIT_INVALID_ARGUMENTS' },
    { name: 'binary replacement', content: 'alpha', edits: [{ oldText: 'alpha', newText: 'new\0value' }], code: 'EDIT_NOT_TEXT' },
    { name: 'invalid unicode replacement', content: 'alpha', edits: [{ oldText: 'alpha', newText: '\ud800' }], code: 'EDIT_NOT_TEXT' },
  ])('rejects $name before any file or record mutation', async ({ content, edits, code }) => {
    const { file, expectedHash } = seed(content)
    const before = fs.statSync(file)
    const result = await editFileTool.execute({ path: file, expectedHash, edits }, ctx)
    expect(result).toMatchObject({ success: false, error: code, metadata: { code, fileMutationApplied: false } })
    expect(fs.readFileSync(file)).toEqual(Buffer.from(content))
    expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs)
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toEqual([])
  })

  it('refuses a stale full-file hash even when the selected oldText still matches', async () => {
    const { file, expectedHash } = seed('alpha\r\nold footer')
    fs.writeFileSync(file, 'alpha\r\nmanual footer')
    const result = await editFileTool.execute({ path: file, expectedHash, edits: [{ oldText: 'alpha', newText: 'beta' }] }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_VERSION_CONFLICT', metadata: {
      expectedHash, actualHash: hashFileContent('alpha\r\nmanual footer'), fileMutationApplied: false,
    } })
    expect(fs.readFileSync(file, 'utf8')).toBe('alpha\r\nmanual footer')
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toEqual([])
  })

  it.each([
    { name: 'invalid.txt', content: Buffer.from([0xff, 0xfe, 0x61]), code: 'EDIT_NOT_TEXT' },
    { name: 'binary.txt', content: Buffer.from([0x61, 0x00, 0x62]), code: 'EDIT_NOT_TEXT' },
    { name: 'pretend.pdf', content: Buffer.from('alpha'), code: 'EDIT_NOT_TEXT' },
  ])('rejects unsupported source $name with no mutation', async ({ name, content, code }) => {
    const { file, expectedHash } = seed(content, name)
    const result = await editFileTool.execute({ path: file, expectedHash, edits: [{ oldText: 'a', newText: 'b' }] }, ctx)
    expect(result).toMatchObject({ success: false, error: code })
    expect(fs.readFileSync(file)).toEqual(content)
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toEqual([])
  })

  it('edits and reverts a text file above the durable snapshot threshold', async () => {
    const original = `${'x'.repeat(MAX_CHANGE_CONTENT_BYTES)}\nUNIQUE_TARGET\n${'y'.repeat(10_000)}`
    const { file, expectedHash } = seed(original, 'large.txt')
    const result = await editFileTool.execute({ path: file, expectedHash,
      edits: [{ oldText: 'UNIQUE_TARGET', newText: 'UPDATED_TARGET' }] }, ctx)
    expect(result.success).toBe(true)
    expect(result.change).toMatchObject({ truncated: true, oldContent: null, newContent: null,
      oldHash: expectedHash, newHash: hashFileContent(fs.readFileSync(file)), oldSnapshotRef: expect.any(String) })
    const rollback = await store.revertBatch(ctx.tenantId, { sessionId: ctx.sessionId, ids: [String(result.change!.id)] })
    expect(rollback).toMatchObject({ total: 1, reverted: 1, failed: 0, unavailable: 0 })
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('rejects missing files, directories and traversal outside the safe workspace', async () => {
    const args = { expectedHash: hashFileContent('alpha'), edits: [{ oldText: 'alpha', newText: 'beta' }] }
    const missing = await editFileTool.execute({ path: path.join(root, 'missing.txt'), ...args }, ctx)
    expect(missing).toMatchObject({ success: false, error: 'EDIT_FILE_MISSING' })
    expect((await editFileTool.execute({ path: root, ...args }, ctx)).success).toBe(false)
    const outside = await editFileTool.execute({ path: path.join(root, '..', 'outside.txt'), ...args }, ctx)
    expect(outside.success).toBe(false)
    expect(outside.output).toContain('outside any bound workspace')
    expect(fs.existsSync(path.join(root, 'missing.txt'))).toBe(false)
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toEqual([])
  })

  it('does not create a duplicate change for a no-op replacement', async () => {
    const { file, expectedHash } = seed('alpha')
    const result = await editFileTool.execute({ path: file, expectedHash, edits: [{ oldText: 'alpha', newText: 'alpha' }] }, ctx)
    expect(result).toMatchObject({ success: true, metadata: { noChange: true, newHash: expectedHash } })
    expect(result.change).toBeUndefined()
    expect(await store.list(ctx.tenantId, ctx.sessionId)).toEqual([])
  })

  it('serializes parent and child aliases so only one edit of an expected version succeeds', async () => {
    const { file, expectedHash } = seed('alpha', 'real/file.txt')
    const alias = path.join(root, 'alias')
    fs.symlinkSync(path.dirname(file), alias, process.platform === 'win32' ? 'junction' : 'dir')
    const child = { ...ctx, sessionId: 'child', rootSessionId: ctx.sessionId }
    const results = await Promise.all([
      editFileTool.execute({ path: file, expectedHash, edits: [{ oldText: 'alpha', newText: 'parent' }] }, ctx),
      editFileTool.execute({ path: path.join(alias, 'file.txt'), expectedHash, edits: [{ oldText: 'alpha', newText: 'child' }] }, child),
    ])
    expect(results.filter(result => result.success)).toHaveLength(1)
    expect(results.filter(result => !result.success)).toMatchObject([{ error: 'EDIT_VERSION_CONFLICT' }])
    const records = await store.list(ctx.tenantId, ctx.sessionId)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ oldHash: expectedHash, newHash: hashFileContent(fs.readFileSync(file)), runId: 'root-run', turnId: 'root-turn' })
  })

  it('waits for a shared file lock before reading the exact text and corresponding version', async () => {
    const { file } = seed('original')
    const locked = deferred(), release = deferred()
    const writer = withFileLocks([file], async () => { locked.resolve(); await release.promise; fs.writeFileSync(file, 'manual\r\n更新') })
    await locked.promise
    let readFinished = false
    const reading = readFileTool.execute({ path: file, mode: 'exact' }, ctx).then(result => { readFinished = true; return result })
    try { await new Promise(resolve => setImmediate(resolve)); expect(readFinished).toBe(false) }
    finally { release.resolve(); await writer }
    const read = await reading
    expect(JSON.parse(read.output)).toMatchObject({ content: 'manual\r\n更新', expectedHash: hashFileContent('manual\r\n更新') })
  })

  it('reports an applied edit when change persistence fails instead of pretending the file was untouched', async () => {
    const { file, expectedHash } = seed('alpha')
    vi.spyOn(ChangeStore.prototype, 'record').mockRejectedValueOnce(new Error('database unavailable'))
    const result = await editFileTool.execute({ path: file, expectedHash, edits: [{ oldText: 'alpha', newText: 'beta' }] }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_RECORD_FAILED', metadata: { fileMutationApplied: true, rollbackAvailable: false } })
    expect(fs.readFileSync(file, 'utf8')).toBe('beta')
  })

  it('never guesses a similarly named file for an exact read', async () => {
    const { file } = seed('wrong target must not be read', 'newest/file.txt')
    const read = await readFileTool.execute({ path: 'missing/file.txt', mode: 'exact' }, ctx)
    expect(read.success).toBe(false)
    expect(read.output).toContain('does not guess another path')
    expect(read.output).not.toContain('wrong target must not be read')
    expect(fs.readFileSync(file, 'utf8')).toBe('wrong target must not be read')
  })

  it.each(['auto', 'exact', 'edit'])('rejects an oversized %s file before reading its contents into memory', async mode => {
    const { file, expectedHash } = seed('alpha')
    fs.truncateSync(file, Math.max(MAX_FILE_SIZE, 100_000) + 1)
    const read = vi.spyOn(fs, 'readFileSync')
    const result = mode === 'edit'
      ? await editFileTool.execute({ path: file, expectedHash, edits: [{ oldText: 'alpha', newText: 'beta' }] }, ctx)
      : await readFileTool.execute({ path: file, mode }, ctx)
    expect(result.success).toBe(false)
    expect(result.output).toMatch(/too large|at most/i)
    expect(read).not.toHaveBeenCalled()
  })

  it('falls back to line-ending-normalized unique matching on CRLF files and preserves CRLF in newText', async () => {
    const original = 'first=1\r\nsecond=2\r\nthird=3\r\n'
    const { file, expectedHash } = seed(original, 'crlf.txt')
    const result = await editFileTool.execute({
      path: file,
      expectedHash,
      edits: [{ oldText: 'first=1\nsecond=2', newText: 'first=10\nsecond=20' }],
    }, ctx)
    expect(result.success).toBe(true)
    expect(fs.readFileSync(file)).toEqual(Buffer.from('first=10\r\nsecond=20\r\nthird=3\r\n'))
  })

  it('preserves each matched region line ending in mixed CRLF/LF files', async () => {
    const original = 'a=1\r\nb=2\r\nc=3\nd=4\n'
    const { file, expectedHash } = seed(original, 'mixed.txt')
    const result = await editFileTool.execute({
      path: file,
      expectedHash,
      edits: [
        { oldText: 'a=1\nb=2', newText: 'a=10\nb=20' },
        { oldText: 'c=3\r\nd=4', newText: 'c=30\r\nd=40' },
      ],
    }, ctx)
    expect(result.success).toBe(true)
    expect(fs.readFileSync(file)).toEqual(Buffer.from('a=10\r\nb=20\r\nc=30\nd=40\n'))
  })

  it('reports line-ending-only ambiguity clearly when normalized fallback matches multiple locations', async () => {
    const original = 'dup=1\r\nend=0\r\nmid\r\ndup=1\r\nend=0\r\n'
    const { file, expectedHash } = seed(original, 'dup-crlf.txt')
    const result = await editFileTool.execute({
      path: file,
      expectedHash,
      edits: [{ oldText: 'dup=1\nend=0', newText: 'dup=2\nend=9' }],
    }, ctx)
    expect(result).toMatchObject({
      success: false,
      error: 'EDIT_AMBIGUOUS_MATCH',
      metadata: { code: 'EDIT_AMBIGUOUS_MATCH', fileMutationApplied: false, lineEndingMismatch: true },
    })
    expect(result.output).toContain('line endings (CRLF/LF)')
    expect(fs.readFileSync(file)).toEqual(Buffer.from(original))
  })

  it('diagnoses EDIT_NO_MATCH with approximate lines from the first non-empty line', async () => {
    const original = 'alpha\nbeta\ngamma = 1\ndelta\n'
    const { file, expectedHash } = seed(original, 'diag.txt')
    const result = await editFileTool.execute({
      path: file, expectedHash,
      edits: [{ oldText: 'gamma = 1\ndeltaX', newText: 'gamma = 3\ndeltaX' }],
    }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_NO_MATCH', metadata: {
      editIndex: 0, fileMutationApplied: false,
      diagnostics: { candidateLines: [3], whitespaceOnlyDifference: false, lineEndingNormalizedMatch: false },
    } })
    expect(result.output).toContain('line(s) 3')
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('flags whitespace-only differences when EDIT_NO_MATCH is caused by indentation', async () => {
    const original = 'function f() {\n  const value = 1\n}\n'
    const { file, expectedHash } = seed(original, 'indent.txt')
    const result = await editFileTool.execute({
      path: file, expectedHash,
      edits: [{ oldText: 'const  value = 1', newText: 'const value = 2' }],
    }, ctx)
    expect(result).toMatchObject({ success: false, error: 'EDIT_NO_MATCH', metadata: {
      diagnostics: { candidateLines: [], whitespaceOnlyDifference: true },
    } })
    expect(result.output).toContain('whitespace/indentation')
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })
})
