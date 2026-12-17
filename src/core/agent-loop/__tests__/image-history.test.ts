import { describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message, Tool } from '../../agent-context/types.js'
import type { LLMAdapter, LLMStreamChunk } from '../../llm-adapter/types.js'
import { publicHistoryMessages } from '../../../api/http/history-projection.js'
import { projectHistoricalImages } from '../image-history.js'
import { VisualContext } from '../visual-context.js'
import { ReActStrategy } from '../react.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDdwAAAAASUVORK5CYII='

function imageToolMessage(id: string, callId: string, filePath: string, withModelInput = false): Message {
  const payload = JSON.stringify({
    filename: filePath.split('/').pop(),
    mimeType: 'image/png',
    size: 128,
    width: 1024,
    height: 768,
    fileVersion: {
      path: filePath,
      expectedHash: 'sha256:' + 'a'.repeat(64),
      encoding: 'binary-or-non-utf8',
      lineEnding: 'none',
      utf8Bom: false,
    },
    dataUrl: PNG_DATA_URL,
    hasDataUrl: true,
  })
  return {
    id,
    role: 'tool',
    toolCallId: callId,
    toolName: 'read_file',
    content: withModelInput ? '{"display":"kept"}' : payload,
    ...(withModelInput ? { modelInputContent: payload } : {}),
    createdAt: 1,
  }
}

describe('stable request projection', () => {
  const tool = imageToolMessage('tool', 'call', '/shot.png')
  const payload = JSON.parse(String(tool.content))
  const user: Message = { id: 'u', role: 'user', content: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }], createdAt: 1,
    metadata: { initialVisionInput: true, initialVisionImages: [{ ...payload.fileVersion, precision: 'standard' }] } }
  const history: Message[] = [user, ...Array.from({ length: 10 }, (_, i): Message => ({ role: 'assistant', createdAt: i + 2, content: '定位代码' }))]
  const project = (patch: object, window = 128000) => projectHistoricalImages([...history,
    { ...tool, content: JSON.stringify({ ...payload, precision: 'standard', dataUrl: 'data:image/png;base64,YWJj', ...patch }) }],
    { stable: true, retentionWindow: window }).messages
  it('defaults only missing binary fields on visual-input attachments without mutating history', () => {
    const { path, expectedHash } = payload.fileVersion
    const file = Object.freeze({ path, expectedHash, precision: 'standard', exact: false })
    const reuse = (entry: object) => projectHistoricalImages([
      { ...user, metadata: { ...user.metadata, initialVisionImages: [entry] } }, tool,
    ], { stable: true, retentionWindow: 128000 }).messages[1].content
    expect(reuse(file)).toContain('"reused":true')
    expect(reuse({ ...file, encoding: 'invalid' })).not.toContain('"reused":true')
    expect(reuse({ ...file, utf8Bom: 'false' })).not.toContain('"reused":true')
    expect(reuse({ ...file, lineEnding: 'invalid' })).not.toContain('"reused":true')
  })
  it('keeps the attachment through ten steps, and only reuses a matching version and sufficient precision', () => {
    expect(project({})[0]).toBe(user)
    expect(project({}).at(-1)?.content).toContain('"reused":true')
    expect(project({ precision: 'high' }).at(-1)?.content).toContain('base64,YWJj')
    expect(project({ fileVersion: { ...payload.fileVersion, expectedHash: 'sha256:' + 'b'.repeat(64) } }).at(-1)?.content).toContain('base64,YWJj')
    expect(project({}, 1024).at(-1)?.content).toContain('imagePixelsDeferredByBatchBudget')
    expect(project({}, 1024).at(-1)?.content).not.toContain('"reused":true')
    expect(projectHistoricalImages([...history, { role: 'user', content: 'next', createdAt: 20 }], { stable: true }).messages[0].content).not.toEqual(user.content)
  })
})

describe('projectHistoricalImages (view-once pixel unloading)', () => {
  it('keeps trailing unseen parallel image tool results intact until an assistant response follows', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Look at both images', createdAt: 1 },
      { id: 'a1', role: 'assistant', content: '', toolCall: { id: 'c1', name: 'read_file', args: { path: 'a.png' } }, toolCallId: 'c1', createdAt: 2 },
      { id: 'a2', role: 'assistant', content: '', toolCall: { id: 'c2', name: 'read_file', args: { path: 'b.png' } }, toolCallId: 'c2', createdAt: 3 },
      imageToolMessage('t1', 'c1', 'a.png'),
      imageToolMessage('t2', 'c2', 'b.png'),
    ]

    const active = projectHistoricalImages(messages)
    expect(active.unloadedImages).toBe(0)
    expect(active.messages).toBe(messages)
    expect(String(active.messages[3].content)).toContain(PNG_DATA_URL)
    expect(String(active.messages[4].content)).toContain(PNG_DATA_URL)

    // Output recovery segments do not count as the model having finished consuming the batch.
    const recovering = projectHistoricalImages([
      ...messages,
      { id: 'rec', role: 'assistant', content: '', createdAt: 4, metadata: { outputToolRecovery: true } },
    ])
    expect(recovering.unloadedImages).toBe(0)

    // Once the assistant responds or invokes another tool, both prior images unload in request projection.
    const nextStep = projectHistoricalImages([
      ...messages,
      { id: 'a3', role: 'assistant', content: 'I saw both images.', toolCall: { id: 'c3', name: 'generate_image', args: { prompt: 'cat' } }, toolCallId: 'c3', createdAt: 5 },
      { id: 't3', role: 'tool', toolCallId: 'c3', toolName: 'generate_image', content: '{"path":"生成图片/out.png"}', createdAt: 6 },
    ])
    expect(nextStep.unloadedImages).toBe(2)
    for (const idx of [3, 4]) {
      const parsed = JSON.parse(String(nextStep.messages[idx].content))
      expect(parsed.hasDataUrl).toBe(false)
      expect(parsed.imagePixelsUnloaded).toBe(true)
      expect(parsed.dataUrl).toBeUndefined()
      expect(parsed.path).toBe(idx === 3 ? 'a.png' : 'b.png')
      expect(parsed.width).toBe(1024)
      expect(parsed.fileVersion.path).toBe(idx === 3 ? 'a.png' : 'b.png')
      expect(nextStep.messages[idx].modelInputContent).toBeUndefined()
    }
    // Original durable messages are untouched.
    expect(String(messages[3].content)).toContain(PNG_DATA_URL)
    expect(String(messages[4].content)).toContain(PNG_DATA_URL)
  })

  it('unloads historical user inline image blocks while preserving the latest user turn and browser snapshot metadata', () => {
    const snapshot = {
      tab: { title: 'App', url: 'https://example.test', navigationId: 1 },
      text: 'Hello',
      elements: [{ role: 'button', name: 'Submit', ref: '1:1' }],
      viewport: { width: 1200, height: 800 },
      screenshot: { width: 1, height: 1, retainedForDisplay: true },
      truncated: false,
    }
    const browserMsg: Message = {
      id: 't-browser',
      role: 'tool',
      toolCallId: 'c-browser',
      toolName: 'browser_snapshot',
      content: JSON.stringify({ ...snapshot, screenshot: { dataUrl: PNG_DATA_URL, width: 1, height: 1 } }),
      modelInputContent: JSON.stringify({
        filename: 'browser-snapshot.png',
        mimeType: 'image/png',
        size: 68,
        dataUrl: PNG_DATA_URL,
        hasDataUrl: true,
        browserSnapshot: snapshot,
      }),
      createdAt: 2,
    }
    const messages: Message[] = [
      {
        id: 'u1',
        role: 'user',
        content: [
          { type: 'text', text: 'Old turn with inline image' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
        createdAt: 1,
      },
      browserMsg,
      { id: 'a1', role: 'assistant', content: 'Checked page.', createdAt: 3 },
      {
        id: 'u2',
        role: 'user',
        content: [
          { type: 'text', text: 'Current turn inline image' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
        createdAt: 4,
      },
    ]

    const projected = projectHistoricalImages(messages)
    expect(projected.unloadedImages).toBe(2)

    const oldUser = projected.messages[0]
    expect(JSON.stringify(oldUser.content)).not.toContain(PNG_DATA_URL)
    expect(JSON.stringify(oldUser.content)).toContain('Historical image pixels unloaded')

    const unloadedBrowser = projected.messages[1]
    expect(unloadedBrowser.modelInputContent).toBeUndefined()
    const parsedBrowser = JSON.parse(String(unloadedBrowser.content))
    expect(parsedBrowser.hasDataUrl).toBe(false)
    expect(parsedBrowser.dataUrl).toBeUndefined()
    expect(parsedBrowser.browserSnapshot.elements).toEqual([{ role: 'button', name: 'Submit', ref: '1:1' }])

    // Latest user turn keeps its inline pixels if any were explicitly provided.
    expect(JSON.stringify(projected.messages[3].content)).toContain(PNG_DATA_URL)
  })

  it.each(['legacy', 'stable'])('preserves durable pixels with %s request projection after intervening tools', async policy => {
    const history: Message[] = []
    const toolDefs: Tool[] = [
      { name: 'read_file', description: 'Read file', parameters: { type: 'object' }, execute: async () => ({ success: true, output: '' }) },
      { name: 'noop', description: 'Noop', parameters: { type: 'object' }, execute: async () => ({ success: true, output: 'ok' }) },
    ]
    const seenRequests: Message[][] = []
    const prompts: string[] = []
    let step = 0
    const llm: LLMAdapter = {
      model: 'vision-test',
      provider: 'fixture',
      complete: vi.fn(),
      countTokens: () => 0,
      stream: vi.fn(async function* (messages: Message[]): AsyncGenerator<LLMStreamChunk> {
        seenRequests.push(messages.map(m => ({ ...m })))
        // Mid-turn steering is sent as requestContext, not the cached system header.
        prompts.push([arguments[1]?.systemPrompt, arguments[1]?.requestContext].join('\n'))
        const current = step++
        if (current === 0 || current === 2) {
          yield { done: true, content: '', toolCalls: [{ id: current ? 'read-2' : 'read-1', name: 'read_file', args: '{"path":"sheet.png"}', index: 0 }], promptTokens: 10, completionTokens: 10 }
        } else if (current === 1) {
          yield { done: true, content: 'Looked at sheet.png.', toolCalls: [{ id: 'noop-1', name: 'noop', args: '{}', index: 0 }], promptTokens: 20, completionTokens: 10 }
        } else {
          yield { done: true, content: 'All done.', promptTokens: 15, completionTokens: 10 }
        }
      }),
    }
    const ctx = {
      tenantId: 't1',
      sessionId: 's1',
      rootRunId: 'r1',
      turnId: 'turn-1',
      userMessageId: 'user-1',
      assistantMessageId: 'asst-1',
      workspaceDir: '.',
      tokenBudget: 100_000,
      modelCaps: { vision: true, contextWindow: 100_000 },
      history: {
        getHistory: async () => history.map(m => ({ ...m })),
        getFullHistory: async () => history.map(m => ({ ...m })),
        append: async (message: Message) => { history.push(message); return message.id },
        microCompactToolResults: async () => ({ cleared: 0, freedChars: 0 }),
        compress: async () => ({ preTokens: 0, postTokens: 0 }),
      },
      tools: {
        list: () => toolDefs,
        listForModel: () => toolDefs,
        has: (name: string) => toolDefs.some(t => t.name === name),
        executionMode: (name: string) => name === 'read_file' ? 'readonly' : 'serial',
        preflight: async () => undefined,
        execute: vi.fn(async (name: string) => {
          if (name === 'read_file') {
            return {
              success: true,
              output: JSON.stringify({
                filename: 'sheet.png',
                mimeType: 'image/png',
                size: 68,
                width: 1,
                height: 1,
                fileVersion: {
                  path: 'sheet.png',
                  expectedHash: 'sha256:' + 'b'.repeat(64),
                  encoding: 'binary-or-non-utf8',
                  lineEnding: 'none',
                  utf8Bom: false,
                },
                dataUrl: PNG_DATA_URL,
                hasDataUrl: true,
              }),
            }
          }
          return { success: true, output: 'ok' }
        }),
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', policy)
    try {
      for await (const _frame of new ReActStrategy(llm, { maxIterations: 5, maxOutputTokens: 100 }).run('Inspect sheet.png and continue.', ctx)) {
        // consume stream
      }
    } finally { vi.unstubAllEnvs() }
    expect(seenRequests).toHaveLength(4)
    if (policy === 'stable') {
      for (const request of seenRequests.slice(1)) expect(JSON.stringify(request).split(PNG_DATA_URL)).toHaveLength(2)
      expect(seenRequests[3].find(m => m.role === 'tool' && m.toolCallId === 'read-1')).toEqual(
        seenRequests[1].find(m => m.role === 'tool' && m.toolCallId === 'read-1'))
      expect(seenRequests[3].find(m => m.role === 'tool' && m.toolCallId === 'read-2')?.content).toContain('"reused":true')
      expect(prompts.join('')).not.toContain('已发送过同版本图片')
      expect(history.filter(m => m.role === 'tool' && String(m.content).includes(PNG_DATA_URL))).toHaveLength(2)
      return
    }
    expect(prompts.slice(0, 3).join('')).not.toContain('已发送过同版本图片')
    expect(prompts[3]).toContain('已发送过同版本图片')
    expect(JSON.stringify(seenRequests[3])).toContain(PNG_DATA_URL)
    expect(ctx.logger.debug).toHaveBeenCalledWith(expect.objectContaining({ imageReads: 2, uniqueImages: 1,
      presentedImages: 2, duplicateReads: 1, rereadsAfterPresentation: 1 }), 'Task image delivery')
    // Iteration 1 (right after read_file): pixels MUST be present.
    expect(JSON.stringify(seenRequests[1])).toContain(PNG_DATA_URL)
    // Iteration 2 (after model responded and moved on to noop): pixels MUST be unloaded.
    expect(JSON.stringify(seenRequests[2])).not.toContain(PNG_DATA_URL)
    const unloadedToolMsg = seenRequests[2].find(m => m.role === 'tool' && m.toolCallId === 'read-1')!
    expect(JSON.parse(String(unloadedToolMsg.content))).toMatchObject({
      path: 'sheet.png',
      hasDataUrl: false,
      imagePixelsUnloaded: true,
    })
    // Durable history still preserves the original read_file tool result.
    const storedToolMsg = history.find(m => m.role === 'tool' && m.toolCallId === 'read-1')!
    expect(String(storedToolMsg.content)).toContain(PNG_DATA_URL)
  })

  it('counts only final dispatches and excludes deferred, failed, changed and unversioned images from reminders', () => {
    const visual = new VisualContext()
    const images = [imageToolMessage('a', '1', 'a.png'), imageToolMessage('b', '2', 'b.png')]
    const [a, b] = images.map(m => JSON.parse(String(m.content)).fileVersion)
    visual.recordRead('a', a)
    visual.recordRead('b', b)
    projectHistoricalImages(images, { visual }) // discarded budget preview
    expect(visual.state('a')).toBe('loaded')
    const request = projectHistoricalImages(images, { visual, maxBatchBase64Chars: 1 })
    visual.finish(request.messages, 'success')
    expect(visual.state('a')).toBe('presented')
    expect(visual.state('b')).toBe('deferred')
    const later = projectHistoricalImages([...images, { role: 'assistant', content: 'next' }], { visual })
    expect(JSON.parse(String(later.messages[1].content)).imagePixelsDeferredByBatchBudget).toBe(true)
    visual.recordRead('c', b)
    visual.recordRead('d', { ...a, expectedHash: 'sha256:' + 'b'.repeat(64) })
    visual.recordRead('e', undefined)
    visual.recordRead('f', undefined)
    expect(visual.reminder()).toBeUndefined()
    visual.recordRead('g', a)
    expect(visual.reminder()).toContain('同版本')
    expect(visual.metrics()).toMatchObject({ presentedImages: 1, deferredImages: 1, duplicateReads: 2, rereadsAfterPresentation: 1 })
    const other = new VisualContext()
    other.recordRead('a', a)
    other.finish(projectHistoricalImages(images, { visual: other }).messages, 'rejected_413')
    other.recordRead('retry', a)
    expect(other.metrics()).toMatchObject({ presentedImages: 0, rejectedImages413: 1 })
    expect(other.reminder()).toBeUndefined()
  })

  it('shares the batch budget across user and tool pixels and charges only delivered initial images', () => {
    const visual = new VisualContext()
    const tool = imageToolMessage('tool', 'read', 'a.png')
    const file = JSON.parse(String(tool.content)).fileVersion
    visual.registerInitial('u', [file, { ...file, path: 'b.png' }])
    const image = { type: 'image_url', image_url: { url: PNG_DATA_URL } }
    const user: Message = { id: 'u', role: 'user', content: 'compare', createdAt: 1,
      metadata: { initialVisionInput: true }, modelInputContent: [image, image] }
    const request = projectHistoricalImages([user, tool], { visual, maxBatchBase64Chars: PNG_DATA_URL.split(',')[1].length })
    expect(request.deferredImages).toBe(2)
    expect(JSON.stringify(request.messages).split(PNG_DATA_URL)).toHaveLength(2)
    expect(request.messages[0].modelInputContent).toBeUndefined()
    visual.finish(request.messages, 'success')
    expect(visual.metrics()).toMatchObject({ initialImageCount: 1, imageReads: 0, deferredImages: 1 })
    visual.recordRead('new-read', file)
    expect(visual.reminder()).toContain('同版本')
    const next = projectHistoricalImages([user, { role: 'assistant', content: 'next', createdAt: 2 }, tool])
    expect(JSON.stringify(next.messages[0])).not.toContain(PNG_DATA_URL)
    expect(JSON.stringify(next.messages[2])).toContain(PNG_DATA_URL)
    const recovered = projectHistoricalImages([user], { forceUnloadMessageIds: new Set(['u']) })
    expect(JSON.stringify(recovered.messages)).toContain('413')
    expect(JSON.stringify(recovered.messages)).not.toContain(PNG_DATA_URL)
    expect(user.modelInputContent).toHaveLength(2)
  })

  it('retains small images briefly during read-only exploration and releases on edits, observations, new images or budget limits', () => {
    const visual = new VisualContext()
    const toolA = imageToolMessage('t1', 'c1', 'a.png')
    const toolB = imageToolMessage('t2', 'c2', 'b.png')
    const fileA = JSON.parse(String(toolA.content)).fileVersion
    const fileB = JSON.parse(String(toolB.content)).fileVersion
    visual.registerInitial('u1', [fileA, fileB])
    const image = { type: 'image_url', image_url: { url: PNG_DATA_URL } }
    const user: Message = { id: 'u1', role: 'user', content: 'compare', createdAt: 1,
      metadata: { initialVisionInput: true }, modelInputContent: [image, image] }
    const first = projectHistoricalImages([user], { visual, retentionWindow: 128000 })
    visual.finish(first.messages, 'success')

    // Read-only exploration without a settled observation keeps the comparison pair within budget.
    visual.afterTools(new Set(['grep']), '')
    const history: Message[] = [user, { id: 'a1', role: 'assistant', content: '', createdAt: 2 }]
    const second = projectHistoricalImages(history, { visual, retentionWindow: 128000 })
    expect(JSON.stringify(second.messages[0]).split(PNG_DATA_URL)).toHaveLength(3)
    visual.finish(second.messages, 'success')
    expect(visual.metrics()).toMatchObject({ retainedImages: 2 })

    // A second read-only step still fits the <=256KiB 2-step window.
    visual.afterTools(new Set(['read_file']), '继续对照细节')
    const third = projectHistoricalImages(history, { visual, retentionWindow: 128000 })
    expect(JSON.stringify(third.messages[0]).split(PNG_DATA_URL)).toHaveLength(3)
    visual.finish(third.messages, 'success')
    expect(visual.metrics()).toMatchObject({ retainedImages: 4 })

    // Window exhausted on the 3rd extra step -> unloaded automatically.
    visual.afterTools(new Set(['grep']), '')
    const fourth = projectHistoricalImages(history, { visual, retentionWindow: 128000 })
    expect(JSON.stringify(fourth.messages[0])).not.toContain(PNG_DATA_URL)

    // Entering an edit tool releases immediately even with remaining quota.
    const visualEdit = new VisualContext()
    visualEdit.recordRead('t1', fileA)
    const toolFirst = projectHistoricalImages([toolA], { visual: visualEdit, retentionWindow: 128000 })
    visualEdit.finish(toolFirst.messages, 'success')
    visualEdit.afterTools(new Set(['edit_file']), '')
    const afterEdit = projectHistoricalImages([toolA, { id: 'a2', role: 'assistant', content: '', createdAt: 2 }], { visual: visualEdit, retentionWindow: 128000 })
    expect(JSON.stringify(afterEdit.messages[0])).not.toContain(PNG_DATA_URL)

    // Settled observation without explicit comparison releases early.
    visualEdit.afterTools(new Set(['grep']), '已完成需求确认，下面修改样式。')
    const afterObs = projectHistoricalImages([toolA, { id: 'a2', role: 'assistant', content: '', createdAt: 2 }], { visual: visualEdit, retentionWindow: 128000 })
    expect(JSON.stringify(afterObs.messages[0])).not.toContain(PNG_DATA_URL)

    // File version change invalidates older receipt.
    visualEdit.recordRead('t1-new', { ...fileA, expectedHash: 'sha256:' + 'c'.repeat(64) })
    visualEdit.afterTools(new Set(['grep']), '')
    const afterVersionChange = projectHistoricalImages([toolA, { id: 'a2', role: 'assistant', content: '', createdAt: 2 }], { visual: visualEdit, retentionWindow: 128000 })
    expect(JSON.stringify(afterVersionChange.messages[0])).not.toContain(PNG_DATA_URL)
  })

  it('defers excess parallel unseen images past the single-request byte budget while keeping the first image lossless', () => {
    const bigUrlA = 'data:image/png;base64,' + 'A'.repeat(800)
    const bigUrlB = 'data:image/png;base64,' + 'B'.repeat(800)
    const makeBigTool = (id: string, callId: string, filePath: string, dataUrl: string): Message => ({
      id,
      role: 'tool',
      toolCallId: callId,
      toolName: 'read_file',
      content: JSON.stringify({
        filename: filePath,
        mimeType: 'image/png',
        size: 600,
        width: 512,
        height: 512,
        fileVersion: {
          path: filePath,
          expectedHash: 'sha256:' + 'c'.repeat(64),
          encoding: 'binary-or-non-utf8',
          lineEnding: 'none',
          utf8Bom: false,
        },
        dataUrl,
        hasDataUrl: true,
      }),
      createdAt: 1,
    })

    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Compare both large images', createdAt: 1 },
      { id: 'a1', role: 'assistant', content: '', toolCall: { id: 'c1', name: 'read_file', args: { path: 'one.png' } }, toolCallId: 'c1', createdAt: 2 },
      { id: 'a2', role: 'assistant', content: '', toolCall: { id: 'c2', name: 'read_file', args: { path: 'two.png' } }, toolCallId: 'c2', createdAt: 3 },
      makeBigTool('t1', 'c1', 'one.png', bigUrlA),
      makeBigTool('t2', 'c2', 'two.png', bigUrlB),
    ]

    const projected = projectHistoricalImages(messages, { maxBatchBase64Chars: 1000 })
    expect(projected.unloadedImages).toBe(0)
    expect(projected.deferredImages).toBe(1)
    // First image stays 100% lossless even if it alone is close to the budget.
    expect(String(projected.messages[3].content)).toContain(bigUrlA)
    // Second image is deferred with anti-hallucination instructions.
    expect(String(projected.messages[4].content)).not.toContain(bigUrlB)
    const deferred = JSON.parse(String(projected.messages[4].content))
    expect(deferred).toMatchObject({
      path: 'two.png',
      hasDataUrl: false,
      imagePixelsDeferredByBatchBudget: true,
    })
    expect(deferred.note).toContain('Do NOT guess')
    expect(deferred.note).toContain('two.png')
    // Durable messages remain completely untouched.
    expect(String(messages[4].content)).toContain(bigUrlB)
  })

  it('persists an internal 413 rejection anchor, emits clear Chinese diagnostics, and unloads rejected pixels on input=null continuation', async () => {
    const history: Message[] = []
    const toolDefs: Tool[] = [
      { name: 'read_file', description: 'Read file', parameters: { type: 'object' }, execute: async () => ({ success: true, output: '' }) },
    ]
    const seenRequests: Message[][] = []
    const outcomes: Array<Record<string, any>> = []
    let callCount = 0
    const llm: LLMAdapter = {
      model: 'vision-test',
      provider: 'fixture',
      complete: vi.fn(),
      countTokens: () => 0,
      stream: vi.fn(async function* (messages: Message[]): AsyncGenerator<LLMStreamChunk> {
        seenRequests.push(messages.map(m => ({ ...m })))
        const current = callCount++
        if (current === 0) {
          yield { done: true, content: '', toolCalls: [{ id: 'read-413', name: 'read_file', args: '{"path":"huge.png"}', index: 0 }], promptTokens: 10, completionTokens: 10 }
        } else if (current === 1) {
          throw Object.assign(new Error('413 Failed to buffer the request body: length limit exceeded'), { status: 413 })
        } else {
          yield { done: true, content: '已按卸载后的元数据继续处理。', promptTokens: 15, completionTokens: 10 }
        }
      }),
    }

    const ctx = {
      tenantId: 't1',
      sessionId: 's413',
      rootRunId: 'r413',
      turnId: 'turn-413',
      userMessageId: 'user-413',
      assistantMessageId: 'asst-413',
      workspaceDir: '.',
      tokenBudget: 100_000,
      modelCaps: { vision: true, contextWindow: 100_000 },
      runObserver: { onOutcome: vi.fn(async outcome => { outcomes.push(outcome) }) },
      history: {
        getHistory: async () => history.map(m => ({ ...m })),
        getFullHistory: async () => history.map(m => ({ ...m })),
        append: async (message: Message) => { history.push(message); return message.id },
        microCompactToolResults: async () => ({ cleared: 0, freedChars: 0 }),
        compress: async () => ({ preTokens: 0, postTokens: 0 }),
      },
      tools: {
        list: () => toolDefs,
        listForModel: () => toolDefs,
        has: (name: string) => toolDefs.some(t => t.name === name),
        executionMode: () => 'readonly',
        preflight: async () => undefined,
        execute: vi.fn(async () => ({
          success: true,
          output: JSON.stringify({
            filename: 'huge.png',
            mimeType: 'image/png',
            size: 68,
            width: 1,
            height: 1,
            fileVersion: {
              path: 'huge.png',
              expectedHash: 'sha256:' + 'd'.repeat(64),
              encoding: 'binary-or-non-utf8',
              lineEnding: 'none',
              utf8Bom: false,
            },
            dataUrl: PNG_DATA_URL,
            hasDataUrl: true,
          }),
        })),
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    // Run 1: read_file succeeds, next provider call fails with HTTP 413.
    const frames1: string[] = []
    for await (const frame of new ReActStrategy(llm, { maxIterations: 5, maxOutputTokens: 100 }).run('看一眼 huge.png', ctx)) {
      frames1.push(frame)
    }
    expect(frames1.join('')).toContain('HTTP 413')
    expect(frames1.join('')).toContain('huge.png')
    expect(outcomes[0]).toMatchObject({
      status: 'failed',
      error: { code: 'PAYLOAD_TOO_LARGE', retryable: false },
    })
    // Internal marker is persisted in durable history, but filtered out from UI public history.
    expect(history.some(m => m.metadata?.imagePayloadRejectedBy413 === true)).toBe(true)
    expect(publicHistoryMessages(history).some(m => m.metadata?.imagePayloadRejectedBy413 === true)).toBe(false)

    // Run 2: input === null continuation must unload the 413-rejected image and NOT send the marker message.
    const frames2: string[] = []
    for await (const frame of new ReActStrategy(llm, { maxIterations: 5, maxOutputTokens: 100 }).run(null, ctx)) {
      frames2.push(frame)
    }
    expect(frames2.join('')).toContain('已按卸载后的元数据继续处理')
    expect(seenRequests).toHaveLength(3)
    expect(JSON.stringify(seenRequests[2])).not.toContain(PNG_DATA_URL)
    expect(seenRequests[2].some(m => m.metadata?.imagePayloadRejectedBy413 === true)).toBe(false)
    const unloadedTool = seenRequests[2].find(m => m.role === 'tool' && m.toolCallId === 'read-413')!
    expect(JSON.parse(String(unloadedTool.content))).toMatchObject({
      path: 'huge.png',
      hasDataUrl: false,
      imagePixelsUnloaded: true,
      imagePayloadRejectedBy413: true,
    })
  })
})
