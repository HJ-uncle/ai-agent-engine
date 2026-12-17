import type { Message } from '../agent-context/types.js'

const stop = /不要|别再|不再|不用|无需|停止|忽略|忘掉|忘记|撤回|删除|换个话题|新任务|只看|仅看|\b(?:ignore|forget|stop|discard|without|never|don't|do not|new task|only use)\b/
const sensitive = /隐私|敏感|保密|机密|密码|口令|验证码|密钥|秘钥|私钥|凭证|令牌|身份证|护照|银行卡|信用卡|病历|手机号|二维码|\b(?:private|sensitive|confidential|pass(?:word|code)|credential[s]?|secret|api[ _-]?key|token|otp|passport|credit card|bank statement)\b/
const image = /截图|照片|图片|图像|画面|张图|图中|图里|图上|\b(?:images?|screenshots?|photos?|pictures?)\b/
const comparison = /对比|比较|差异|区别|不同之处|变化|\b(?:compare|contrast|differences?|changed)\b/
const previous = /上(?:一)?张|上次|前面|之前|刚才|那张|前一张|\b(?:previous|earlier|last|prior|that)\b/
const follow = /^(?:(?:那|好|好的|行|可以|请|就|现在|接着|继续|再|直接|帮我|按刚才的|按上面的|[，,\s])+(?:(?:修复|修好|修改|改|解决|处理|分析|检查|优化|实现|执行)(?:一下|它|这个|这个问题|一下它)?|怎么(?:修|改|解决)|怎么办)|继续|接着做|(?:修复|解决|处理|改好)它)[吧呢啊。！？!?]*$|^(?:(?:then |please |now |just )*(?:fix|solve|change|update) (?:it|that|this)|continue|go ahead)[.!]?$/
const nonVisual = /生图|生成.{0,8}(?:图片|图像|照片)|复制|移动|重命名|另存|保存到|\b(?:generate|copy|rename|move|save as)\b/
const followTask = /继续|刚才|接着|修复|解决|如何|怎么|为什么|哪里|再看|调整|优化|修改|\b(?:continue|fix|why|how|adjust|update)\b/

function intent(message: Message, scope: string): string | undefined {
  const m = message.metadata
  if (m?.visualScope !== scope || m.sensitive || m.visualSensitive || m.private) return
  const raw = m.visualIntent
  if (typeof raw !== 'string' || raw.length > 512) return
  const text = raw.normalize('NFKC').trim().toLowerCase()
  if (!text || sensitive.test(text) || stop.test(text)) return
  return text
}

function internal(message: Message): boolean {
  const m = message.metadata
  return message.role !== 'user' || !!(m?.internal || m?.synthetic || m?.steer || m?.collaborationDelivery
    || m?.continuation || m?.executionContinuation || m?.outputContinuation || m?.emptyOutputRecovery)
}

function related(a: string, b: string): boolean {
  // Generic actions or the word 'image' alone are not a shared task.
  const topics = a.match(/登录|按钮|布局|菜单|弹窗|报错|错误|页面|表格|样式|颜色|导航|标题|图标|边框|字体|间距|\b[a-z][a-z0-9_-]{3,}\b/g) ?? []
  return topics.some(t => !image.test(t) && !followTask.test(t) && !comparison.test(t)
    && !/^(?:this|that|what|with|from|please|about|there|have|does|show|your)$/.test(t) && b.includes(t))
}

/** Select source turns only. Never inspect provider input, attachment text or projected pixels. */
export function recentImages(messages: readonly Message[], current: number, scope: string): number[] {
  const user = messages[current]
  if (!scope?.trim() || !user || internal(user)) return []
  const query = intent(user, scope)
  if (!query || nonVisual.test(query)) return []
  const compare = comparison.test(query)
  const first = /(?:最早|第一张|第1张|最初).{0,5}(?:图|照片|画面)|\bfirst (?:image|screenshot|photo)\b/.test(query)
  const named = /\.(?:png|jpe?g|gif|webp|bmp|tiff|svg)\b/.test(query)
  const explicit = first || named
  const ref = /(?:上|那|前)一?张|图中|图里|图上/.test(query) || (image.test(query)
    && (previous.test(query) || /这张|这些|所有|两张|再看|再分析|\b(?:this|these|those|both|again)\b/.test(query)))
  if (!named && /(?:图|第)\s*(?:[2-9]|\d{2,}|[二三四五六七八九十])/.test(query)) return []
  const hasNew = user.metadata.initialVisionInput === true
  if (hasNew && !compare && !explicit && !(ref && previous.test(query))) return []
  if (!explicit && !ref && !compare && !follow.test(query) && !followTask.test(query)) return []

  const result: number[] = []
  const turns = new Set<string>()
  if (user.metadata.turnId) turns.add(user.metadata.turnId)
  let age = 0
  for (let i = current - 1; i >= 0; i--) {
    const message = messages[i]
    if (internal(message)) continue
    const m = message.metadata
    const id = m?.turnId
    if (id && turns.has(id)) continue
    if (id) turns.add(id)
    if (++age > 2 && !explicit) break
    const text = intent(message, scope)
    // Missing metadata and scope changes cannot be bridged, even by an explicit reference.
    if (!text) return first ? [] : result
    if (m.initialVisionInput !== true) {
      if (!explicit && !ref && !compare && !follow.test(text) && !image.test(text) && !related(query, text)) break
      continue
    }
    const files = Array.isArray(m.initialVisionImages) ? m.initialVisionImages : []
    if (named) {
      const matches = files.filter((file: { path?: string }) => {
        const name = typeof file?.path === 'string' ? file.path.split(/[\\/]/).pop()?.normalize('NFKC').toLowerCase() : undefined
        if (!name || !name.includes('.')) return false
        const at = query.indexOf(name)
        return at >= 0 && (at === 0 || !/[a-z0-9_-]/.test(query[at - 1]))
      })
      if (!matches.length) continue
      if (matches.length !== files.length || result.length) return []
      result.push(i)
    } else if (first) {
      if (files.length > 1) return []
      result[0] = i
    } else if (compare && (ref || hasNew || related(query, text) || /^(?:对比|比较)(?:一下)?[。!?！]*$/.test(query))) {
      result.push(i)
      if (hasNew || files.length > 1 || /上(?:一)?张|前一张|\b(?:previous|last)\b/.test(query)) break
    } else if (!compare && (ref || follow.test(query) || (followTask.test(query) && related(query, text)))) {
      if (files.length > 1 && !/这些|所有|全部|these|all/.test(query)) return []
      return [i]
    } else break
  }
  return result
}
