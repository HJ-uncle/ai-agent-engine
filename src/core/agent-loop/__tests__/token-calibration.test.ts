import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/types.js'
import type { LLMAdapter, LLMAdapterOptions, LLMStreamChunk } from '../../llm-adapter/types.js'
import { prepareRequestContext } from '../../llm-adapter/request-attempt.js'
import { FallbackAdapter } from '../../llm-adapter/retry.js'
import { ReActStrategy } from '../react.js'
import { estimateRequestInput } from '../finalization.js'
import {
  calibrateInputTokens,
  createCalibrationAnchor,
  restoreCalibrationAnchor,
} from '../token-calibration.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))
afterEach(() => { vi.unstubAllEnvs() })

describe('token calibration', () => {
  it('uses observed promptTokens baseline plus raw delta when local heuristic overestimates', () => {
    // Reproduces work-eee29741: observed=153,053 vs rawEstimate=207,825, next turn +28,838 raw delta.
    const anchor = createCalibrationAnchor('gemini-4-neon', 153_053, 207_825)
    expect(calibrateInputTokens(207_825 + 28_838, anchor, 'gemini-4-neon')).toBe(153_053 + 28_838)

    // Reproduces work-home-a7e1b684: observed=173,715 vs rawEstimate=200,202, next turn +26,500 raw delta.
    const screenshotAnchor = createCalibrationAnchor('gemini-4-neon', 173_715, 200_202)
    expect(calibrateInputTokens(200_202 + 26_500, screenshotAnchor, 'gemini-4-neon')).toBe(173_715 + 26_500)
  })

  it('honors upward calibration when upstream counts more tokens than local heuristic', () => {
    const anchor = createCalibrationAnchor('gemini-4-neon', 230_777, 223_790)
    expect(calibrateInputTokens(223_790 + 5_000, anchor, 'gemini-4-neon')).toBe(230_777 + 5_000)
    // Shrinking history still scales upward proportionally.
    expect(calibrateInputTokens(100_000, anchor, 'gemini-4-neon')).toBe(Math.ceil(100_000 * (230_777 / 223_790)))
  })

  it('scales proportionally with a 0.5x floor when history shrinks (e.g. write projection or 413 downscale)', () => {
    const anchor = createCalibrationAnchor('gemini-4-neon', 160_000, 200_000)
    expect(calibrateInputTokens(150_000, anchor, 'gemini-4-neon')).toBe(120_000)

    const extremeAnchor = createCalibrationAnchor('gemini-4-neon', 85_000, 200_000) // ratio=0.425
    expect(calibrateInputTokens(100_000, extremeAnchor, 'gemini-4-neon')).toBe(50_000)
  })

  it('rejects untrustworthy downward readings (uncached-only gateways or tiny synthetic mocks)', () => {
    // Ratio below 0.40 -> rejected, falls back to uncalibrated raw estimate.
    const uncachedOnly = createCalibrationAnchor('gemini-4-neon', 12_000, 100_000)
    expect(calibrateInputTokens(110_000, uncachedOnly, 'gemini-4-neon')).toBe(110_000)

    // Small anchor (< 512 tokens) -> rejected for downward calibration.
    const smallMock = createCalibrationAnchor('gemini-4-neon', 200, 400)
    expect(calibrateInputTokens(450, smallMock, 'gemini-4-neon')).toBe(450)

    // Model switch invalidates calibration.
    const otherModel = createCalibrationAnchor('gemini-4-neon', 150_000, 200_000)
    expect(calibrateInputTokens(210_000, otherModel, 'claude-sonnet')).toBe(210_000)
  })

  it('restores anchor across turns using rawRequestInputTokenEstimate and stops at compaction summaries', () => {
    const withSplit: Message[] = [
      { role: 'user', content: 'hi', createdAt: 1 },
      {
        role: 'assistant',
        content: 'ok',
        modelId: 'gemini-4-neon',
        createdAt: 2,
        usage: { currentPromptTokens: 150_000, promptTokens: 150_000 },
        metadata: {
          contextUsageEstimated: false,
          contextUsageProvisional: false,
          requestInputTokenEstimate: 155_000,
          rawRequestInputTokenEstimate: 205_000,
        },
      },
      { role: 'user', content: 'next', createdAt: 3 },
    ]
    expect(restoreCalibrationAnchor(withSplit, 'gemini-4-neon')).toEqual({
      model: 'gemini-4-neon',
      observedPromptTokens: 150_000,
      estimatedAtAnchor: 205_000,
    })
    expect(restoreCalibrationAnchor(withSplit, 'other-model')).toBeUndefined()

    // Legacy messages without rawRequestInputTokenEstimate fall back to requestInputTokenEstimate.
    const legacy: Message[] = [
      {
        role: 'assistant',
        content: 'ok',
        modelId: 'gemini-4-neon',
        createdAt: 2,
        usage: { currentPromptTokens: 160_000 },
        metadata: {
          contextUsageEstimated: false,
          requestInputTokenEstimate: 200_000,
        },
      },
    ]
    expect(restoreCalibrationAnchor(legacy, 'gemini-4-neon')).toEqual({
      model: 'gemini-4-neon',
      observedPromptTokens: 160_000,
      estimatedAtAnchor: 200_000,
    })

    // Provisional or estimated assistant messages are ignored.
    const provisional: Message[] = [
      {
        role: 'assistant',
        content: 'partial',
        modelId: 'gemini-4-neon',
        createdAt: 2,
        usage: { currentPromptTokens: 160_000 },
        metadata: {
          contextUsageEstimated: false,
          contextUsageProvisional: true,
          rawRequestInputTokenEstimate: 200_000,
        },
      },
    ]
    expect(restoreCalibrationAnchor(provisional, 'gemini-4-neon')).toBeUndefined()

    // Prefix compaction summary placed at index 0 invalidates older pre-compaction assistant messages.
    const postCompaction: Message[] = [
      {
        role: 'system',
        content: 'summary',
        createdAt: 100,
        metadata: { isCompactSummary: true },
      },
      {
        role: 'assistant',
        content: 'retained suffix before compaction',
        modelId: 'gemini-4-neon',
        createdAt: 50,
        usage: { currentPromptTokens: 190_000 },
        metadata: {
          contextUsageEstimated: false,
          rawRequestInputTokenEstimate: 205_000,
        },
      },
    ]
    expect(restoreCalibrationAnchor(postCompaction, 'gemini-4-neon')).toBeUndefined()
  })

  it('keeps prepareRequestContext and FallbackAdapter aligned with calibration', async () => {
    const bigChinese = '中文上下文内容用于测试本地估算偏高但真实分词更短的场景。'.repeat(200)
    const rawEstimate = estimateRequestInput([{ role: 'user', content: bigChinese, createdAt: 1 }], 'sys', [], undefined)
    const observed = Math.floor(rawEstimate * 0.65)
    const anchor = createCalibrationAnchor('gemini-4-neon', observed, rawEstimate)!
    const tighterWindow = observed + 2_000 // Smaller than rawEstimate, larger than calibrated!
    expect(tighterWindow).toBeLessThan(rawEstimate)

    // Same model with calibration passes prepareRequestContext without CONTEXT_WINDOW_EXCEEDED.
    const prepared = prepareRequestContext(
      {
        model: 'gemini-4-neon',
        contextWindow: tighterWindow,
        requestInputTokenEstimate: observed,
        inputCalibration: anchor,
      },
      { model: 'gemini-4-neon', system: 'sys', messages: [{ role: 'user', content: bigChinese }], tools: [] },
    )
    expect(prepared.requestInputTokenEstimate).toBeLessThan(tighterWindow)

    // Different model ignores calibration and enforces raw estimate.
    expect(() =>
      prepareRequestContext(
        {
          model: 'fallback-model',
          contextWindow: tighterWindow,
          requestInputTokenEstimate: observed,
          inputCalibration: anchor,
        },
        { model: 'fallback-model', system: 'sys', messages: [{ role: 'user', content: bigChinese }], tools: [] },
      ),
    ).toThrow(/exceeds its configured context window/)

    // FallbackAdapter drops primary calibration when failing over to another model.
    const primary: LLMAdapter = {
      provider: 'fixture',
      model: 'gemini-4-neon',
      async complete() { throw Object.assign(new Error('503'), { status: 503 }) },
      async *stream(): AsyncGenerator<LLMStreamChunk> { throw Object.assign(new Error('503'), { status: 503 }) },
      countTokens: () => 0,
    }
    const fallback: LLMAdapter = {
      provider: 'fixture',
      model: 'fallback-model',
      async complete() { return { content: 'ok', promptTokens: 1, completionTokens: 1, finishReason: 'stop' } },
      async *stream(): AsyncGenerator<LLMStreamChunk> { yield { done: true, content: 'ok' } },
      countTokens: () => 0,
    }
    const chain = new FallbackAdapter({
      primary,
      fallbacks: [fallback],
      modelContextWindows: { 'gemini-4-neon': tighterWindow, 'fallback-model': tighterWindow },
    })
    await expect(
      chain.complete([{ role: 'user', content: bigChinese, createdAt: 1 }], {
        model: 'gemini-4-neon',
        systemPrompt: 'sys',
        tools: [],
        contextWindow: tighterWindow,
        maxTokens: 100,
        requestInputTokenEstimate: observed,
        inputCalibration: anchor,
      }),
    ).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED', model: 'fallback-model' })
  })

  it('prevents premature compaction in ReActStrategy and persists both calibrated and raw estimates', async () => {
    vi.stubEnv('COMPRESS_THRESHOLD_RATIO', '0.92')
    const initialPrompt = '中文历史背景信息，用于制造首轮较大的本地估算基线。'.repeat(260)
    const cjkToolBody = '这是一段较长的中文工具输出，用来触发本地一点五倍叠加一点二倍的估算虚高。'.repeat(120)
    const toolDef = {
      name: 'chinese_report',
      description: 'Return a Chinese report',
      parameters: { type: 'object', properties: {} },
    }
    const history: Message[] = []
    const compressSpy = vi.fn(async () => ({ preTokens: 0, postTokens: 0 }))
    const seenOptions: LLMAdapterOptions[] = []
    const seenRawEstimates: number[] = []
    let call = 0
    const llm: LLMAdapter = {
      provider: 'fixture',
      model: 'gemini-4-neon',
      complete: vi.fn(),
      countTokens: () => 0,
      stream: vi.fn(async function* (messages, options): AsyncGenerator<LLMStreamChunk> {
        seenOptions.push(options ?? { model: 'gemini-4-neon' })
        const rawEst = estimateRequestInput(messages, options?.systemPrompt, options?.tools ?? [], options?.requestContext)
        seenRawEstimates.push(rawEst)
        call++
        if (call === 1) {
          // Upstream reports real promptTokens = 60% of raw estimate (simulating CJK overestimation).
          const realPrompt = Math.floor(rawEst * 0.6)
          yield {
            done: true,
            model: 'gemini-4-neon',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc-1', name: 'chinese_report', args: '{}', index: 0 }],
            promptTokens: realPrompt,
            completionTokens: 20,
          }
          return
        }
        yield {
          done: true,
          content: '全部完成',
          model: 'gemini-4-neon',
          finishReason: 'stop',
          promptTokens: Math.floor(rawEst * 0.6),
          completionTokens: 10,
        }
      }),
    }

    const firstRaw = estimateRequestInput(
      [{ role: 'user', content: initialPrompt, createdAt: Date.now() }],
      undefined,
      [toolDef],
      undefined,
    )
    // Context window chosen so turn 1 fits (including injected system/runtime prompts),
    // uncalibrated turn-2 estimate (> 0.92 * window) would force compaction,
    // while calibrated turn-2 estimate stays safely below 0.92 * window.
    const windowSize = Math.ceil((firstRaw + 4_000) * 1.25)
    const ctx = {
      tenantId: 'default',
      sessionId: 'calibration-react-test',
      rootRunId: 'root-cal-1',
      turnId: 'turn-cal-1',
      userMessageId: 'user-cal-1',
      assistantMessageId: 'assistant-cal-1',
      workspaceDir: '.',
      tokenBudget: 1_000_000,
      modelCaps: { contextWindow: windowSize },
      modelContextWindowConfigured: true,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      history: {
        append: vi.fn(async (message: Message) => { history.push(message); return message.id ?? 'msg' }),
        getHistory: vi.fn(async () => [...history]),
        getFullHistory: vi.fn(async () => [...history]),
        getRawTokenCount: vi.fn(async () => 0),
        microCompactToolResults: vi.fn(async () => ({ cleared: 0, freedTokens: 0 })),
        compress: compressSpy,
      },
      tools: {
        list: vi.fn(() => [toolDef]),
        has: () => false,
        preflight: vi.fn(async () => undefined),
        executionMode: () => 'serial',
        execute: vi.fn(async () => ({ success: true, output: cjkToolBody })),
      },
      runObserver: {
        onOutcome: vi.fn(async () => undefined),
        onOutput: vi.fn(),
        onToolStart: vi.fn(),
        onToolEnd: vi.fn(),
      },
    } as unknown as AgentContext

    let out = ''
    for await (const frame of new ReActStrategy(llm, { maxIterations: 4 }).run(initialPrompt, ctx)) {
      if (!frame.startsWith('\x00__')) out += frame
    }

    expect(out).toContain('全部完成')
    expect(seenOptions).toHaveLength(2)
    // Uncalibrated turn-2 raw estimate + output reservation would have crossed the 0.92 threshold.
    const outputReservation = Math.min(8192, Math.max(256, Math.floor(windowSize * 0.05)))
    expect(seenRawEstimates[1] + outputReservation).toBeGreaterThan(Math.floor(windowSize * 0.92))
    // With calibration active, compaction was NOT prematurely triggered.
    expect(compressSpy).not.toHaveBeenCalled()
    expect(seenOptions[1].inputCalibration?.model).toBe('gemini-4-neon')
    expect(seenOptions[1].requestInputTokenEstimate!).toBeLessThan(seenRawEstimates[1])

    // Final assistant message stores calibrated value for UI and raw estimate for next-turn anchor.
    const finalAssistant = [...history].reverse().find(m => m.role === 'assistant')
    expect(finalAssistant?.metadata?.requestInputTokenEstimate).toBe(seenOptions[1].requestInputTokenEstimate)
    expect(finalAssistant?.metadata?.rawRequestInputTokenEstimate).toBe(seenRawEstimates[1])

    // Cross-turn restoration uses rawRequestInputTokenEstimate (not the calibrated value).
    const restored = restoreCalibrationAnchor(history, 'gemini-4-neon')
    expect(restored).toEqual({
      model: 'gemini-4-neon',
      observedPromptTokens: Math.floor(seenRawEstimates[1] * 0.6),
      estimatedAtAnchor: seenRawEstimates[1],
    })
  })
})
