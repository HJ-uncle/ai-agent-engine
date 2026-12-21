/** Model-input evidence: labels remain beside their actual image bytes, including
 * a missing middle image, and history keeps labels without copying file content. */
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../../core/agent-context/index.js'

vi.mock('node:fs', () => ({
  constants: { O_RDONLY: 0, O_NOFOLLOW: 0, R_OK: 4 },
  default: {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0, R_OK: 4 },
    existsSync: (path: string) => !path.includes('missing'),
    readFileSync: (path: string) => {
      if (!path.endsWith('.gif')) return Buffer.from(path)
      const bytes = Buffer.alloc(Number(/(\d+)mb/.exec(path)?.[1] ?? 0) * 1024 * 1024 || 64)
      bytes.write('GIF89a')
      const edge = path.includes('large') ? 1600 : 16
      bytes.writeUInt16LE(edge, 6)
      bytes.writeUInt16LE(edge, 8)
      bytes.write(path, 13)
      return bytes
    },
    lstatSync: (path: string) => {
      if (path.includes('missing')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      if (path.includes('oversized-12mb')) return { isFile: () => true, size: 12 * 1024 * 1024 }
      if (path.includes('huge-40mb')) return { isFile: () => true, size: 40 * 1024 * 1024 }
      if (path.endsWith('.gif')) return { isFile: () => true, size: Number(/(\d+)mb/.exec(path)?.[1] ?? 0) * 1024 * 1024 || 64 }
      return { isFile: () => true, size: path.length }
    },
    accessSync: (path: string) => {
      if (path.includes('missing')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
  },
}))
vi.mock('../../../../workspace/index.js', () => ({ workspaceManager: { resolveSafePath: (_ctx: unknown, path: string) => path === 'verified.gif' ? '/workspace/verified.gif' : path } }))
vi.mock('../../../../tools/file/index.js', () => ({ readFileTool: { execute: async ({ path }: { path: string }) => ({ success: true, output: 'text of ' + path }) } }))
vi.mock('../../../../tools/file/vision-proxy.js', () => ({ isVisionProxyConfigured: () => false, describeImageWithVisionProxy: vi.fn() }))

import { autoProcessAttachments } from '../attachment-auto-processor.js'
import { attachmentHistoryMetadata } from '../../../../core/attachment-input.js'

const context = { logger: { warn: vi.fn() } } as unknown as AgentContext

describe('automatic initial vision input', () => {
  const options = { isVisionModel: true, autoVisionInput: true, deferVisionImageInlining: true }
  const process = (messageText: string, names: string[], reader = true, ctx = context) =>
    autoProcessAttachments(ctx, messageText, messageText, names.map(name => ({ name })), {
      ...options, messageText, deferVisionImageInlining: reader, hasImageGeneration: true,
    })

  it('keeps selected images in attachment order with their original labels, bytes and hashes', async () => {
    const messageText = '比较第五张和图2的不同'
    const result = await autoProcessAttachments(context, [
      { type: 'text', text: messageText }, { type: 'workspace_image', name: 'b.gif' },
      { type: 'workspace_file', name: 'e.gif' },
    ], messageText, ['a.gif', 'notes.txt', 'b.gif', 'missing.gif', 'd.gif'].map(name => ({ name })), { ...options, messageText })
    expect(result.initialVisionImages?.map(image => image.path)).toEqual(['b.gif', 'e.gif'])
    expect(result.prompt).toEqual([
      expect.objectContaining({ type: 'text' }), { type: 'text', text: '【图2（文件：b.gif）】' },
      expect.objectContaining({ type: 'image_url' }), { type: 'text', text: '【图5（文件：e.gif）】' },
      expect.objectContaining({ type: 'image_url' }), expect.objectContaining({ text: expect.stringContaining('图3（文件：missing.gif）') }),
    ])
    if (!Array.isArray(result.prompt)) throw new Error('expected native images')
    const prompt = result.prompt
    for (const [index, name] of ['b.gif', 'e.gif'].entries()) {
      const bytes = Buffer.from(prompt[2 + 2 * index].image_url.url.split(',')[1], 'base64')
      expect(bytes.toString('ascii', 13, 18)).toBe(name)
      expect(result.initialVisionImages?.[index].expectedHash).toBe(`sha256:${createHash('sha256').update(bytes).digest('hex')}`)
    }
  })

  it.each(['只复制图1到新目录', '不要看图，告诉我路径', '不要分析图片', '仅作为参考图生成一张海报', 'copy the image'])('keeps paths only for %s', async text => {
    for (const reader of [true, false]) {
      const result = await process(text, ['first.png'], reader)
      expect(result.visionInlined).toBe(false)
      expect(result.initialVisionImages).toBeUndefined()
      expect(result.prompt).toContain('first.png')
      expect(result.prompt).not.toContain('data:image/')
    }
  })

  it('allows visual work before generation, and uses frozen labels rather than array offsets', async () => {
    const messageText = '先分析图10，再生成图片'
    const result = await autoProcessAttachments(context, messageText, messageText, [
      { name: 'first.png', referenceLabel: '图1' }, { name: 'last.png', referenceLabel: '图10' },
    ], { ...options, messageText, hasImageGeneration: true })
    expect(result.initialVisionImages).toEqual([{ path: 'last.png', expectedHash: `sha256:${createHash('sha256').update('last.png').digest('hex')}` }])
  })

  afterEach(() => { vi.unstubAllEnvs() })

  it('uses validated paths and distinguishes exact requests from small originals', async () => {
    const exact = await process('分析原图', ['verified.gif'])
    expect(exact.initialVisionImages?.[0]).toMatchObject({ path: '/workspace/verified.gif', exact: true })
    expect((await process('分析', ['verified.gif'])).initialVisionImages?.[0]).not.toHaveProperty('exact')
  })

  it('applies soft limits after the first image, never exceeding hard limits', async () => {
    const names = Array.from({ length: 9 }, (_, i) => `${i + 1}.gif`)
    expect((await process('分析', names)).initialVisionImages).toHaveLength(8)
    expect((await process('分析', ['4mb.gif', '3mb.gif', '2mb.gif'])).initialVisionImages?.map(i => i.path)).toEqual(['4mb.gif', '2mb.gif'])
    expect((await process('分析', ['7mb.gif', '2mb.gif'])).initialVisionImages).toHaveLength(1)
    expect((await process('分析原图', ['7mb.gif', '2mb.gif', 'extra.gif'])).initialVisionImages).toHaveLength(2)
    const small = { ...context, modelCaps: { contextWindow: 10_000 } } as AgentContext
    expect((await process('分析', names, true, small)).initialVisionImages).toHaveLength(3)
    expect((await process('分析原图', names, false, small)).initialVisionImages).toHaveLength(5)
    expect((await process('分析', ['large.gif'], false, small)).visionInlined).toBe(false)
  })

  it('limits legacy reader-enabled input to four, 3 MiB, and 8192 visual tokens or 10% of context', async () => {
    vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'legacy')
    const count = await process('对比所有图片', ['1.gif', '2.gif', '3.gif', '4.gif', '5.gif'])
    expect(count.initialVisionImages?.map(image => image.path)).toEqual(['1.gif', '2.gif', '3.gif', '4.gif'])
    expect(count.prompt.at(-1)).toEqual(expect.objectContaining({ text: expect.stringContaining('read_file({ path: "5.gif" })') }))
    const bytes = await process('看看', ['2mb.gif', 'other-2mb.gif', '1mb.gif'])
    expect(bytes.initialVisionImages?.map(image => image.path)).toEqual(['2mb.gif', '1mb.gif'])
    const tokens = await process('', ['large.gif', 'first.jpg', 'second.webp'])
    expect(tokens.initialVisionImages?.map(image => image.path)).toEqual(['first.jpg'])
    const small = { ...context, modelCaps: { contextWindow: 10_000 } } as AgentContext
    expect((await process('看看', ['a.gif', 'b.gif'], true, small)).initialVisionImages?.map(image => image.path)).toEqual(['a.gif'])
  })

  it('preserves native input without a reader up to 9 MiB total, never recommending unavailable tools', async () => {
    const result = await process('描述', ['large-5mb.gif', '5mb.gif', '4mb.gif', 'oversized-12mb.png'], false)
    expect(result.initialVisionImages?.map(image => image.path)).toEqual(['large-5mb.gif', '4mb.gif'])
    expect(result.prompt.at(-1)).toEqual(expect.objectContaining({ text: expect.stringContaining('超过聊天视觉单图 9 MiB') }))
    expect(result.prompt.at(-1)).not.toEqual(expect.objectContaining({ text: expect.stringContaining('read_file') }))
  })

  it('does not activate automatic native vision on text-only models', async () => {
    const result = await autoProcessAttachments(context, '', '', [{ name: 'first.png' }], { ...options, messageText: '', isVisionModel: false })
    expect(result.prompt).toContain('当前模型不支持视觉且未配置可用的视觉代理')
    expect(result.initialVisionImages).toBeUndefined()
  })
})

describe('attachment reference labels', () => {
  it('keeps image label and bytes adjacent without renumbering after a failed image', async () => {
    const result = await autoProcessAttachments(context, '比较图1和图3', '比较图1和图3', [
      { name: 'first.png', referenceLabel: '图1', attachmentId: 'one' },
      { name: 'missing.png', referenceLabel: '图2', attachmentId: 'two' },
      { name: 'third.png', referenceLabel: '图3', attachmentId: 'three' }
    ], { isVisionModel: true, messageText: '比较图1和图3' })
    expect(result.visionInlined).toBe(true)
    expect(result.processedFiles).toEqual(['first.png', 'third.png'])
    expect(result.prompt).toEqual([
      expect.objectContaining({ type: 'text' }),
      { type: 'text', text: '【图1（文件：first.png）】' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('first.png').toString('base64')}` } },
      { type: 'text', text: '【图3（文件：third.png）】' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('third.png').toString('base64')}` } },
      { type: 'text', text: expect.stringContaining('【图2（文件：missing.png）】\n附件读取失败') }
    ])
  })

  it('defers vision image pixel inlining to on-demand read_file while keeping labels and referencePaths guidance', async () => {
    const result = await autoProcessAttachments(context, '绑定这个角色三视图', '绑定这个角色三视图', [
      { name: '.ae/attachments/sheet.png', type: 'image/png', referenceLabel: '图1', attachmentId: 'sheet-1' },
      { name: '.ae/attachments/missing.png', type: 'image/png', referenceLabel: '图2', attachmentId: 'missing-2' },
    ], {
      isVisionModel: true,
      deferVisionImageInlining: true,
      hasImageGeneration: true,
      messageText: '绑定这个角色三视图',
    })
    expect(result.visionInlined).toBe(false)
    expect(result.processedFiles).toEqual(['.ae/attachments/sheet.png'])
    expect(typeof result.prompt).toBe('string')
    expect(result.prompt).toContain('【图1（文件：.ae/attachments/sheet.png） 内容】')
    expect(result.prompt).toContain('read_file({ path: ".ae/attachments/sheet.png" })')
    expect(result.prompt).toContain('referencePaths')
    expect(result.prompt).toContain('【图2（文件：.ae/attachments/missing.png）】\n附件读取失败')
    expect(result.prompt).not.toContain('data:image/')
  })

  it('guides oversized vision attachments (> 9 MiB) to direct generate_image referencePaths without compression', async () => {
    const deferred = await autoProcessAttachments(context, '请用大图做角色参考', '请用大图做角色参考', [
      { name: '.ae/attachments/oversized-12mb.png', type: 'image/png', referenceLabel: '图1' },
      { name: '.ae/attachments/huge-40mb.png', type: 'image/png', referenceLabel: '图2' },
    ], {
      isVisionModel: true,
      deferVisionImageInlining: true,
      hasImageGeneration: true,
      messageText: '请用大图做角色参考',
    })
    expect(deferred.visionInlined).toBe(false)
    expect(deferred.prompt).toContain('超过聊天视觉单图 9 MiB 上限')
    expect(deferred.prompt).not.toContain('mode: "ocr"')
    expect(deferred.prompt).toContain('未超过生图 32 MiB 上限')
    expect(deferred.prompt).toContain('referencePaths')
    expect(deferred.prompt).toContain('同时超过了生图参考图 32 MiB 上限')

    const nonDeferred = await autoProcessAttachments(context, '看看大图', '看看大图', [
      { name: 'oversized-12mb.png', type: 'image/png', referenceLabel: '图1' },
    ], {
      isVisionModel: true,
      deferVisionImageInlining: false,
      messageText: '看看大图',
    })
    expect(nonDeferred.visionInlined).toBe(false)
    expect(typeof nonDeferred.prompt).toBe('string')
    expect(nonDeferred.prompt).toContain('超过聊天视觉单图 9 MiB 上限')
    expect(nonDeferred.prompt).not.toContain('data:image/')
  })

  it('keeps labels in fallback image notice and ordinary file text when native vision is unavailable', async () => {
    const result = await autoProcessAttachments(context, '', '', [
      { name: 'first.png', referenceLabel: '图1' }, { name: 'notes.txt', referenceLabel: '附件1' }
    ], { isVisionModel: false, messageText: '' })
    expect(result.visionInlined).toBe(false)
    expect(result.prompt).toContain('【图1（文件：first.png） 内容】\n当前模型不支持视觉且未配置可用的视觉代理')
    expect(result.prompt).toContain('【附件1（文件：notes.txt） 内容】\ntext of notes.txt')
  })

  it('persists original display name, stable identity and frozen label without inline bytes', () => {
    expect(attachmentHistoryMetadata({ name: '.ae/a.png', displayName: '原图.png', type: 'image/png', attachmentId: 'a', referenceLabel: '图10', size: 42, content: 'secret-bytes', encoding: 'base64' }))
      .toEqual({ name: '.ae/a.png', displayName: '原图.png', type: 'image/png', attachmentId: 'a', referenceLabel: '图10', size: 42 })
    expect(attachmentHistoryMetadata({ name: 'legacy.png' })).toEqual({ name: 'legacy.png' })
  })
})
