import { ImageGenerationError, MAX_IMAGE_REFERENCES } from './client.js'

export interface ImageFramePlan {
  prompt: string
  useLastImage?: boolean
  referencePaths?: string[]
}
export type ImageFrameState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'
export interface ConfirmedImageInput {
  sourceImage?: { runId: string; assetId: string }
  sourceAttachment?: { messageId: string; attachmentId: string }
}
export interface ImageBatchFrame extends ImageFramePlan {
  index: number
  state: ImageFrameState
  /** Set only after this frame's validated inputs are resolved; unknown files are not lineage claims. */
  confirmedInputs?: ConfirmedImageInput[]
  assetId?: string
  error?: string
}
export interface ImageBatchProgress {
  frames: ImageBatchFrame[]
}
export interface DirectImageBatch {
  count: number
  mode?: 'independent' | 'sequence'
}
const fail = (text: string): never => {
  throw new ImageGenerationError(text)
}
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))
function framePrompt(value: unknown): string {
  // FormData serializes lone newlines as CRLF. Record a single wire spelling for JSON and multipart
  // so copying a frame's stored prompt always returns exactly what the gateway received.
  const prompt = typeof value === 'string' ? value.trim().replace(/\r\n|\r|\n/g, '\r\n') : ''
  return prompt && prompt.length <= 32000 ? prompt : fail('每张图需要 1 至 32000 字的画面描述。')
}
function frameReferencePaths(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_IMAGE_REFERENCES)
    return fail(`referencePaths 最多指定 ${MAX_IMAGE_REFERENCES} 张工作区参考图路径。`)
  const normalized: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return fail('referencePaths 的每一项必须是工作区内的本地文件路径字符串。')
    const trimmed = entry.trim()
    if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed))
      return fail('referencePaths 包含无效的文件路径。')
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|data:)/i.test(trimmed))
      return fail('referencePaths 只允许当前工作区内的本地文件路径，不支持远程 URL 或 data URL。')
    normalized.push(trimmed)
  }
  return normalized.length ? normalized : undefined
}
export function delegatedPlan(input: unknown): { frames: ImageFramePlan[]; only: boolean } {
  if (
    !record(input) ||
    Object.keys(input).some((key) => !['prompt', 'frames', 'useLastImage', 'referencePaths', 'onlyRequestedDeliverable'].includes(key)) ||
    (input.onlyRequestedDeliverable !== undefined && typeof input.onlyRequestedDeliverable !== 'boolean')
  )
    return fail('请提供一张图的 prompt，或按顺序提供至少一个 frames。')
  if ('frames' in input && ('prompt' in input || 'useLastImage' in input || 'referencePaths' in input))
    return fail('批次请在每一帧内指定 prompt、useLastImage 和 referencePaths，不要与单图参数混用。')
  const source = 'frames' in input
    ? input.frames
    : [{ prompt: input.prompt, useLastImage: input.useLastImage, referencePaths: input.referencePaths }]
  if (!Array.isArray(source) || source.length < 1)
    return fail('请至少提供一个要生成的画面。未发送出图请求。')
  const frames = source.map((frame): ImageFramePlan => {
    if (
      !record(frame) ||
      Object.keys(frame).some((key) => key !== 'prompt' && key !== 'useLastImage' && key !== 'referencePaths') ||
      (frame.useLastImage !== undefined && typeof frame.useLastImage !== 'boolean')
    )
      return fail('每帧提供 prompt；要参考上一帧时将 useLastImage 设为 true，需要固定参考工作区原图时提供 referencePaths。')
    const refs = frameReferencePaths(frame.referencePaths)
    return {
      prompt: framePrompt(frame.prompt),
      ...(frame.useLastImage ? { useLastImage: true } : {}),
      ...(refs ? { referencePaths: refs } : {})
    }
  })
  return { frames, only: input.onlyRequestedDeliverable === true }
}
// A direct image connection has no text planner. Count requested output units rather than people,
// reference attachments, layout panels, resolutions or quantities mentioned inside the scene.
const zhDigits: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
}
const zhUnits: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
function parseChineseNumber(raw: string): number | undefined {
  if (!raw || !/^[零〇一二两三四五六七八九十百千]+$/.test(raw)) return undefined
  let total = 0
  let current = 0
  let lastUnit = 0
  let sawZero = false
  for (const ch of raw) {
    if (ch in zhDigits) {
      const digit = zhDigits[ch]
      if (digit === 0) {
        sawZero = true
        current = 0
      } else {
        current = digit
      }
      continue
    }
    const unit = zhUnits[ch]
    if (!unit) return undefined
    const factor = current === 0 && !sawZero && (unit === 10 || total === 0) ? 1 : current
    if (factor === 0) return undefined
    total += factor * unit
    current = 0
    lastUnit = unit
    sawZero = false
  }
  if (current > 0) {
    // Handle colloquial trailing omission such as 二百五 (250) or 一百二 (120) when no 零 precedes it.
    total += !sawZero && lastUnit >= 100 ? current * (lastUnit / 10) : current
  }
  return total > 0 ? total : undefined
}
const enOnes: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19
}
const enTens: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90
}
function parseEnglishNumber(raw: string): number | undefined {
  const tokens = raw
    .toLowerCase()
    .replace(/-/g, ' ')
    .split(/\s+/)
    .filter((token) => token && token !== 'and')
  if (!tokens.length) return undefined
  let total = 0
  let current = 0
  for (const token of tokens) {
    if (token in enOnes) current += enOnes[token]
    else if (token in enTens) current += enTens[token]
    else if (token === 'hundred') current = (current || 1) * 100
    else if (token === 'thousand') {
      total += (current || 1) * 1000
      current = 0
    } else return undefined
  }
  const value = total + current
  return value > 0 ? value : undefined
}
const enWord =
  '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)'
const number = `(\\d+|[一二两三四五六七八九十百千][零〇一二两三四五六七八九十百千]*|${enWord}(?:(?:\\s+and\\s+|\\s+|-)${enWord})*)`
function asCount(value: string): number | undefined {
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) ? parsed : undefined
  }
  return parseChineseNumber(trimmed) ?? parseEnglishNumber(trimmed)
}
const zhUnit =
  '(?:张(?!桌|椅|床|纸|脸|嘴)|幅|帧|个\\s*(?:(?:连贯|连续|独立|不同|完整|单独|新的|动作|的)\\s*)*(?:画面|镜头|分镜|版本))'
const enUnit =
  '(?:(?:separate|independent|consecutive|different|sequential|additional|more|storyboard)\\s+)*(?:frames?|images?|pictures?|photos?|illustrations?|shots?)\\b'
const directCount = new RegExp(
  '(?:生成|画出|再画|给我画|画|再出|在出|输出|制作|出|来|补|要|(?:render|generate|draw|create|make|give me)\\b)\\s*(?:(?:一批|一组|另外|共|总共|一共|需要|some|another|[：:])\\s*)?' +
    number +
    '\\s*(?:' +
    zhUnit +
    '|' +
    enUnit +
    ')',
  'i'
)
const frontCount = new RegExp('^\\s*' + number + '\\s*(?:' + zhUnit + '|' + enUnit + ')', 'i')
const clauses = /[,，。！!？?；;：:\n]+/
const imageOnly = new RegExp(
  '^\\s*(?:(?:一共|总共|共|要|需要|给我|分别|请)\\s*)*' +
    number +
    '\\s*(?:张(?:\\s*(?:(?:连续|连贯|独立|不同|新的|分镜|的)\\s*)*(?:图像|图片|照片|图|插画|插图|海报|分镜图?))?|幅(?:画|图像|图片|插画|图)?|帧(?:画面)?|个\\s*(?:(?:连贯|连续|独立|不同|动作|的)\\s*)*(?:画面|镜头|分镜)|' +
    enUnit +
    ')\\s*(?:即可|就好|please)?\\s*$',
  'i'
)
function explicitCount(text: string): number | undefined {
  const directed = directCount.exec(text)
  if (directed) {
    const count = asCount(directed[1])
    if (count !== undefined) return count
  }
  const front = frontCount.exec(text)
  if (front && !/^\s*(?:参考|输入|底图|原图|references?\b|source\b)/i.test(text.slice(front[0].length))) {
    const count = asCount(front[1])
    if (count !== undefined) return count
  }
  // E.g. “老人放下可乐，然后走过来，两个画面”. A reference count is never an order.
  const suffix = imageOnly.exec(text.trim().split(clauses).filter(Boolean).at(-1) ?? '')
  return suffix ? asCount(suffix[1]) : undefined
}
const explicitAllStoryboardPattern =
  /(?:(?:生成|画|画出|出|输出|制作|渲染|把|将|按照剧情|按剧情|按分镜|把下面|将下面|把以上|把这些).{0,18}(?:全部|所有|每一|整套|完整).{0,6}(?:分镜|帧|镜头|画面)|(?:全部|所有)(?:的)?(?:分镜|帧|镜头|画面).{0,10}(?:都|全部)?(?:出|画|生成|输出|制作)|(?:分镜|帧|镜头|画面).{0,6}(?:全部|所有|都).{0,6}(?:出|画|生成|输出|制作)|(?:generate|render|draw|create|produce)\s+(?:all|every)\s+(?:the\s+)?(?:storyboard\s+)?(?:frames|shots|scenes|panels)\b)/i
const singleCompositePattern = /(?:一张|一幅|合成一张|拼成一张|同一张|单张|拼图|九宫格|四宫格|三格漫画|single image|one image|collage|grid)/i
function wantsAllStoryboards(text: string): boolean {
  if (singleCompositePattern.test(text)) return false
  return explicitAllStoryboardPattern.test(text)
}
const explicitFrameLine =
  /^\s*(?:[-*•]\s*)?(?:第\s*(\d+|[一二两三四五六七八九十百千][零〇一二两三四五六七八九十百千]*)\s*(?:帧|镜|镜头|分镜|幕|场|张|幅|图|画面)|(?:分镜|镜头|帧|画面|场次|Shot|Frame|Scene)\s*#?\s*(\d+))\s*[:：、.\-)\s]+(.+)$/i
const numberedListLine = /^\s*(?:[-*•]\s*)?(?:(\d+)\s*[.、)）:：]|[(（](\d+)[)）])\s*(.+)$/
interface ExtractedStoryboard {
  preamble: string
  items: string[]
  explicitLabels: boolean
}
function extractStoryboardItems(text: string): ExtractedStoryboard | undefined {
  const lines = text.split(/\r\n|\r|\n/)
  const parseWith = (pattern: RegExp, explicitLabels: boolean): ExtractedStoryboard | undefined => {
    const preambleLines: string[] = []
    const entries: Array<{ num: number; text: string }> = []
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      const match = pattern.exec(line)
      if (match) {
        const rawNum = match[1] ?? match[2] ?? ''
        const num = asCount(rawNum)
        const body = (match[3] ?? '').trim()
        if (num !== undefined && body && num === entries.length + 1) {
          entries.push({ num, text: body })
          continue
        }
      }
      if (entries.length === 0) preambleLines.push(line)
      else entries[entries.length - 1].text += '\n' + line
    }
    if (entries.length < 2) return undefined
    return {
      preamble: preambleLines.join('\n').trim(),
      items: entries.map((entry) => entry.text.trim()),
      explicitLabels
    }
  }
  return parseWith(explicitFrameLine, true) ?? parseWith(numberedListLine, false)
}
function composeFramePrompt(base: string, instruction: string): string {
  const suffix = '\r\n' + instruction.trim().replace(/\r\n|\r|\n/g, '\r\n')
  const normalizedBase = base.trim().replace(/\r\n|\r|\n/g, '\r\n')
  if (normalizedBase.length + suffix.length <= 32000) return framePrompt(normalizedBase + suffix)
  const room = Math.max(1, 32000 - suffix.length)
  return framePrompt(normalizedBase.slice(0, room).trimEnd() + suffix)
}
function referencesPreviousOutput(text: string): boolean {
  const previous =
    '(?:(?:刚才|刚刚|上次|前面|上一轮)(?:生成|画|出|给我|发|的|那|一|张|幅|帧|\\s){0,8}(?:原图|图像|图片|照片|画面|图)|上(?:一|个)\\s*(?:张|幅|帧)(?:原图|图像|图片|照片|画面|图)?)'
  const refer = '(?:沿用|参考|基于|使用|用|照着|根据|延续|接着|继续|保留|修改|编辑|把|将|让|在|以|从)'
  if (
    new RegExp('(?:不(?:要|用|必|须|需)?|别|不要再)\\s*(?:' + refer + ')?\\s*' + previous).test(text) ||
    /(?:ignore|without|not (?:use|using)) (?:the )?(?:last|previous) (?:image|picture|frame)/i.test(text)
  )
    return false
  return (
    new RegExp(
      refer +
        '\\s*' +
        previous +
        '|' +
        previous +
        '(?:为底图|为参考|为基础|基础上|里|中|上|里的|中的).{0,35}(?:改|变|生成|换|删|添|加)|(?:参考|沿用|延续)(?:刚才|刚刚)(?:的|这|那|一|张|幅|帧){0,5}(?=[，,:：。\\s]|$)'
    ).test(text) ||
    /(?:using|use|edit|continue|based on|reference|from) (?:the |my |your )?(?:last|previous|preceding) (?:image|picture|frame|photo)/i.test(
      text
    )
  )
}
export function directPlan(raw: string, setting?: DirectImageBatch): ImageFramePlan[] {
  const prompt = framePrompt(raw)
  const parsedCount = setting?.count !== undefined ? setting.count : explicitCount(prompt)
  const storyboard = extractStoryboardItems(prompt)
  const allRequested = setting?.count === undefined && parsedCount === undefined && wantsAllStoryboards(prompt)
  const useStoryboardItems =
    storyboard !== undefined &&
    ((parsedCount !== undefined && parsedCount === storyboard.items.length) ||
      (parsedCount === undefined &&
        (storyboard.explicitLabels ||
          allRequested ||
          /连贯|连续(?:动作|画面|镜头|的)?|分镜|逐帧|按顺序|依次|sequen(?:ce|tial)|storyboard|consecutive/i.test(
            storyboard.preamble
          ))))
  if (allRequested && !useStoryboardItems) {
    return fail(
      '当前直连图像模型无法从无清单文本自动推断分镜总数。请提供编号分镜列表、指定具体张数，或使用支持出图工具的对话模型按剧情连续出图。未发送出图请求。'
    )
  }
  const requested = parsedCount ?? (useStoryboardItems ? storyboard!.items.length : 1)
  if (!Number.isSafeInteger(requested) || requested < 1)
    return fail('出图数量必须是大于等于 1 的整数。未发送出图请求。')
  const previous = referencesPreviousOutput(prompt)
  if (requested === 1) return [{ prompt, ...(previous ? { useLastImage: true } : {}) }]
  const sequence = setting?.mode
    ? setting.mode === 'sequence'
    : useStoryboardItems ||
      /连贯|连续(?:动作|画面|镜头|的)?|分镜|然后|接着|随后|sequen(?:ce|tial)|storyboard|consecutive|\bthen\b/i.test(
        prompt
      )
  const actions = useStoryboardItems
    ? storyboard!.items
    : sequence
      ? prompt
          .split(/(?:[，,;；。]?\s*(?:然后|接着|随后|最后|and then|\bthen\b)\s*[，,:：]?\s*|[;；])/i)
          .map((s) => s.trim())
          .filter(Boolean)
      : []
  return Array.from({ length: requested }, (_, i) => {
    const instruction = sequence
      ? '整组共' +
        requested +
        '帧，保持人物、场景和画风连贯。只画第' +
        (i + 1) +
        '帧的单幅画面，不做拼图。' +
        (actions.length === requested ? '本帧动作：' + actions[i] : '请依故事动作的先后选择该帧。')
      : '生成本批第' + (i + 1) + '张独立图片（共' + requested + '张）。只返回这一张完整的画面，不拼图。'
    const frameBase =
      useStoryboardItems && storyboard
        ? storyboard.preamble
          ? storyboard.preamble + '\n' + '第' + (i + 1) + '帧：' + storyboard.items[i]
          : '第' + (i + 1) + '帧：' + storyboard.items[i]
        : prompt
    return {
      prompt: composeFramePrompt(frameBase, instruction),
      ...((i === 0 ? previous : sequence) ? { useLastImage: true } : {})
    }
  })
}
