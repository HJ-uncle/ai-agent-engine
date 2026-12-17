import { afterEach, expect, it, vi } from 'vitest'
import { projectHistoricalImages } from '../image-history.js'
import type { Message } from '../../agent-context/types.js'

const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const scope = 'sha256:' + 'a'.repeat(64)
function turn(id: string, visualIntent: string, hashes: string[] = []): Message {
  return { id, createdAt: 1, role: 'user', metadata: { turnId: id, visualScope: scope, visualIntent,
    initialVisionInput: !!hashes.length, initialVisionImages: hashes.map(h => ({path: `/${h}.png`, expectedHash: `sha256:${h.repeat(64)}`})) },
    content: hashes.length ? hashes.map(() => ({ type: 'image_url', image_url: { url } })) : visualIntent }
}
const options = { stable: true, adaptiveScope: scope, retentionWindow: 128000 }
const old = turn('1', '为什么按钮不显示', ['a'])
const next = turn('2', '那就修复它')
const live = (m: Message) => JSON.stringify(m.content).includes(url)
afterEach(() => vi.unstubAllEnvs())
it('requires opt-in and matching scope, respects 413 tombstones and lost anchors', () => {
  const first = (patch = {}) => projectHistoricalImages([old, next], { ...options, ...patch }).messages[0]
  vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'stable')
  expect(live(first())).toBe(false)
  vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'adaptive')
  expect(first()).toBe(old)
  expect(live(first({ adaptiveScope: 'other' }))).toBe(false)
  expect(live(first({ forceUnloadMessageIds: new Set(['1']) }))).toBe(false)
  expect(live(first({ currentUserMissing: true }))).toBe(false)
  expect(live(first({ retentionWindow: 4096 }))).toBe(false)
  expect(live(old)).toBe(true)
})
it('keeps comparison groups atomic and leaves the current turn first claim on bytes', () => {
  vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'adaptive')
  const pair = [turn('1', '按钮截图', ['a', 'b']), turn('2', '对比之前所有截图和新截图', ['c'])]
  const project = (maxBatchBase64Chars: number) => projectHistoricalImages(pair, { ...options, maxBatchBase64Chars }).messages.map(live)
  expect(project(1000)).toEqual([true, true])
  expect(project(2 * url.split(',')[1].length)).toEqual([false, true])
  const same = projectHistoricalImages([old, turn('2', '对比上张截图', ['a'])], options)
  expect(same.messages.map(live)).toEqual([false, true])
})
