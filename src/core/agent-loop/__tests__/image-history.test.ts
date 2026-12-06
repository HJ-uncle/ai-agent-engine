import { describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message, Tool } from '../../agent-context/types.js'
import type { LLMAdapter, LLMStreamChunk } from '../../llm-adapter/types.js'
import { projectHistoricalImages } from '../image-history.js'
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

  it('sends read_file image pixels to the immediately following LLM iteration and unloads them on later iterations while keeping durable history intact', async () => {
    const history: Message[] = []
    const toolDefs: Tool[] = [
      { name: 'read_file', description: 'Read file', parameters: { type: 'object' }, execute: async () => ({ success: true, output: '' }) },
      { name: 'noop', description: 'Noop', parameters: { type: 'object' }, execute: async () => ({ success: true, output: 'ok' }) },
    ]
    const seenRequests: Message[][] = []
    let step = 0
    const llm: LLMAdapter = {
      model: 'vision-test',
      provider: 'fixture',
      complete: vi.fn(),
      countTokens: () => 0,
      stream: vi.fn(async function* (messages: Message[]): AsyncGenerator<LLMStreamChunk> {
        seenRequests.push(messages.map(m => ({ ...m })))
        const current = step++
        if (current === 0) {
          yield { done: true, content: '', toolCalls: [{ id: 'read-1', name: 'read_file', args: '{"path":"sheet.png"}', index: 0 }], promptTokens: 10, completionTokens: 10 }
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

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 5, maxOutputTokens: 100 }).run('Inspect sheet.png and continue.', ctx)) {
      // consume stream
    }

    expect(seenRequests).toHaveLength(3)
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
})
