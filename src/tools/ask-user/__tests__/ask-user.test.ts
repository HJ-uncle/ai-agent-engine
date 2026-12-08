import { describe, expect, it } from 'vitest'
import { askUserTool } from '../index.js'

const ctx = {} as any

describe('ask_user tool schema and preflight validation', () => {
  it('accepts valid single-question calls and valid multi-question batches', async () => {
    await expect(
      askUserTool.preflight?.({
        question: '选择发布渠道',
        options: [{ label: '内测渠道' }, { label: '正式渠道', description: '面向全部用户' }],
      }, ctx)
    ).resolves.toBeUndefined()

    await expect(
      askUserTool.preflight?.({
        questions: [
          {
            id: 'channel',
            header: '渠道',
            question: '选择发布渠道',
            options: [{ label: '内测' }, { label: '正式' }],
          },
          {
            id: 'notify',
            header: '通知',
            question: '需要通知哪些成员？',
            options: [{ label: '研发' }, { label: '测试' }, { label: '运维' }],
            multiSelect: true,
          },
        ],
      }, ctx)
    ).resolves.toBeUndefined()
  })

  it('rejects mixing questions[] with top-level single-question fields', async () => {
    const result = await askUserTool.preflight?.({
      question: '重复顶层问题',
      options: [{ label: 'A' }, { label: 'B' }],
      questions: [{ question: '问题 1', options: [{ label: 'A' }, { label: 'B' }] }],
    }, ctx)
    expect(result?.success).toBe(false)
    expect(result?.error).toBe('ASK_USER_INVALID_ARGUMENTS')
    expect(JSON.parse(result!.output)).toMatchObject({ code: 'ASK_USER_INVALID_ARGUMENTS', retryable: true })
  })

  it('rejects empty questions, too few options, generic-only options, and duplicate ids', async () => {
    const cases = [
      { questions: [] },
      { question: '只有一个选项', options: [{ label: '继续' }] },
      { question: '全是其他', options: [{ label: '其他' }, { label: 'Other' }] },
      {
        questions: [
          { id: 'dup', question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
          { id: 'dup', question: 'Q2', options: [{ label: 'C' }, { label: 'D' }] },
        ],
      },
      {
        questions: [
          { question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
          { question: 'Q2', options: [{ label: '仅一个' }] },
        ],
      },
    ]
    for (const args of cases) {
      const result = await askUserTool.preflight?.(args, ctx)
      expect(result?.success).toBe(false)
      expect(result?.error).toBe('ASK_USER_INVALID_ARGUMENTS')
    }
  })
})
