import { describe, expect, it } from 'vitest'
import type { Message } from '../../agent-context/types.js'
import { recentImages } from '../recent-images.js'

const scope = 'workspace-A'
function user(visualIntent: string, extra = {}): Message {
  return { role: 'user', content: '', metadata: { visualScope: scope, visualIntent, ...extra } }
}
function photo(text = '分析登录页截图', ...paths: string[]) {
  return user(text, { initialVisionInput: true, initialVisionImages: paths.map(path => ({ path })) })
}
const pick = (...messages: Message[]) => recentImages(messages, messages.length - 1, scope)

describe('recentImages', () => {
  it('selects the original source without renewing passive carry', () => {
    const history = [photo(), user('那就修复它'), user('继续')]
    expect(pick(...history.slice(0, 2))).toEqual([0])
    expect(pick(...history)).toEqual([0])
    expect(pick(...history, user('继续'))).toEqual([])
    expect(pick(photo(), user('登录按钮怎么修复？'))).toEqual([0])
  })

  it('skips internal turns, duplicate turn IDs and non-user images', () => {
    const first = photo()
    first.metadata.turnId = 'a'
    const next = user('继续', { turnId: 'b' })
    const ignored = [{ internal: true }, { outputContinuation: true }, { executionContinuation: true },
      { collaborationDelivery: { source: 'user-controller' } }, { steer: true }].map(m => user('忽略', m))
    expect(pick(first, ...ignored, { ...first, role: 'tool' }, next, next, user('修复它'))).toEqual([0])
    expect(pick(first, user('继续', { turnId: 'a' }))).toEqual([])
    expect(pick(first, ignored[0])).toEqual([])
  })

  it('matches explicit references and returns comparisons newest first', () => {
    expect(pick(photo(), photo(), user('比较这两张截图'))).toEqual([1, 0])
    expect(pick(photo(), photo('与之前对比'))).toEqual([0])
    expect(pick(photo(), user('上张图里是什么'))).toEqual([0])
    expect(pick(photo(), photo('看看这张图'))).toEqual([])
    expect(pick(photo('看图', 'a.png', 'b.png'), user('那就修复它'))).toEqual([])
  })

  it('allows an unambiguous older reference but not a passive renewal or ambiguous name', () => {
    const history = [photo('看图', 'D:\\work\\A.png'), user('其他'), photo('看图', 'b.png')]
    expect(pick(...history, user('再看第一张图'))).toEqual([0])
    expect(pick(...history, user('再看 a.png'))).toEqual([0])
    expect(pick(...history, photo('看图', 'a.png'), user('再看 a.png'))).toEqual([])
    expect(pick(...history, user('看上张图'))).toEqual([2])
  })

  it('does not inspect display or injected attachment content', () => {
    const current = user('写天气预报')
    Object.defineProperties(current, { content: { get() { throw Error('display') } }, modelInputContent: { get() { throw Error('injected') } } })
    expect(pick(photo(), current)).toEqual([])
  })

  it.each(['好', '生成一张图片', '怎么截图片？', '再看第二张图', '不要使用之前的截图', '比较数据库性能', '帮我修复账单', '看截图中的验证码', '', '图'.repeat(513)])('rejects unknown, unrelated, revoked or sensitive intent: %.15s', text => {
    expect(pick(photo(), user(text))).toEqual([])
  })

  it('enforces scope, metadata and revocation boundaries', () => {
    expect(pick(photo(), user('停止使用这张图'), user('继续'))).toEqual([])
    expect(pick(photo('看身份证'), user('上张图'))).toEqual([])
    expect(pick(photo(), user('继续', { visualScope: 'workspace-B' }))).toEqual([])
    expect(pick(user('看图', { initialVisionInput: true, visualScope: undefined }), user('继续'))).toEqual([])
    expect(pick(user('看图'), user('继续'))).toEqual([])
    expect(recentImages([photo(), user('继续')], -1, scope)).toEqual([])
  })
})
