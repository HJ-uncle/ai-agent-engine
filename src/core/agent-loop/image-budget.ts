import { imageLimits } from '../utils/image-policy.js'
import { imageAllowance, MAX_NATIVE_IMAGE_BASE64_CHARS } from '../utils/multimodal-context.js'

export interface Candidate {
  url: string
  version?: { path: string; expectedHash: string }
  precision?: string
  // Admission order only; never reorder messages or break tool pairs.
  priority: number
  order: number
}

type Decision = 'live' | 'deferred' | { source: Candidate; repeat: number }
const precision = ['overview', 'standard', 'high', 'original']

// Recompute from surviving authorized messages, never from a cross-run cache or
// an earlier budget preview: a reference is valid only alongside live pixels.
export function chooseImages(items: Candidate[], window: number, maxChars: number) {
  const limits = imageLimits(window)
  const result = new Map<Candidate, Decision>()
  const groups = new Map<string, Candidate[]>()
  const repeats = new Map<Candidate, number>()
  const winners: Candidate[] = []
  let chars = 0, tokens = 0, count = 0
  const hardChars = Math.min(maxChars, MAX_NATIVE_IMAGE_BASE64_CHARS, Math.floor(limits.hardBytes * 4 / 3))
  for (const item of items) {
    const version = item.version
    const key = typeof version?.path === 'string' && version.path && /^sha256:[a-f0-9]{64}$/i.test(version.expectedHash)
      ? JSON.stringify([version.path.replaceAll('\\', '/'), version.expectedHash]) : undefined
    const group = key ? groups.get(key) ?? [] : []
    const rank = precision.indexOf(item.precision ?? '')
    const source = group.find(other => other.url === item.url ||
      (rank >= 0 && precision.indexOf(other.precision ?? '') >= rank))
    if (source) {
      const repeat = (repeats.get(source) ?? 0) + 1
      repeats.set(source, repeat)
      result.set(item, { source, repeat })
      source.priority = Math.min(source.priority, item.priority)
    } else {
      winners.push(item)
      if (key) { group.unshift(item); groups.set(key, group) }
    }
  }
  winners.sort((a, b) => a.priority - b.priority || (a.priority >= 2 ? b.order - a.order : a.order - b.order))
  for (const item of winners) {
    const nextChars = chars + item.url.length - item.url.indexOf(',') - 1
    const nextTokens = tokens + imageAllowance(item)
    const pressure = count >= limits.softCount || nextTokens > limits.softTokens || nextChars * 3 > limits.softBytes * 4
    if (nextChars > hardChars || nextTokens > limits.hardTokens || (pressure && item.priority >= 3 && count > 0)) {
      result.set(item, 'deferred')
    } else {
      chars = nextChars
      tokens = nextTokens
      count++
      result.set(item, 'live')
    }
  }
  for (const [item, decision] of result) {
    if (typeof decision !== 'string' && result.get(decision.source) !== 'live') result.set(item, 'deferred')
  }
  return result
}

// Admit the whole comparison set or none. Optional history may spend only
// the remaining soft budget; never alter the current turn's decisions.
export function admitHistory(current: ReadonlyMap<Candidate, Decision>, history: Candidate[], window: number, maxChars: number): boolean {
  if (!Number.isFinite(window) || window <= 0 || !history.length || history.length > 4) return false
  const limits = imageLimits(window)
  const versions = new Set<string>()
  let chars = 0, tokens = 0, count = 0
  function add(item: Candidate) {
    const hash = item.version?.expectedHash
    if (hash && versions.has(hash)) return false
    if (hash) versions.add(hash)
    chars += item.url.length - item.url.indexOf(',') - 1
    tokens += imageAllowance(item) + 32
    count++
    return true
  }
  for (const item of history) if (!add(item)) return false
  if (chars > Math.floor(2 * 1024 * 1024 * 4 / 3) || tokens > Math.min(12288, Math.floor(window * 0.08))) return false
  for (const [item, state] of current) {
    if (state === 'deferred' || (state === 'live' && !add(item))) return false
  }
  return count <= limits.softCount && tokens <= limits.softTokens && chars <= Math.min(maxChars, limits.softBytes * 4 / 3)
}
