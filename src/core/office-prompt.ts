import type { ExternalSkill } from '../skills/external-loader.js'
import type { Message } from './agent-context/types.js'

interface OfficeTask {
    text: string
    attachments?: readonly { name?: string; path?: string; type?: string; mimeType?: string }[]
    history?: readonly Message[]
}

const format = /\b(?:docx|xlsx|pptx?|pdf|excel|powerpoint|word(?!\s+(?:count|boundary|wrap)))\b|演示文稿|幻灯片|打印版|可编辑办公文件|电子表格(?:文件)?/i
const file = /\.(?:docx|xlsx|pptx|pdf)\b/i
const reading = /读|查看|看看|检查|总结|概括|提取|解读|分析|审阅|梳理|摘要|内容|讲了什么|\b(?:read|review|inspect|summari[sz]e|extract|analy[sz]e)\b/i
const writing = /生成|导出|创建|制作|另存|转换|转成|转为|转出|做(?![个份一下]*(?:总结|分析|概括|摘要))|写入|填入|填写|改|修订|追加|重算|排版|美化|更新|保存|替换|新增|删掉|调整|润色|\b(?:create|write|generate|make|export|convert|edit|revise|update|append|save)\b/i

// Only ambiguous follow-ups need a history lookup. A previous file is not a standing format preference.
export function needsOfficeHistory(text: string): boolean {
    return !format.test(text) && /继续|接着|刚才|上[一次轮份]|这份|原来|再改|改一下|第.{1,6}[页张]|封面|做.{0,30}项目的|把.{0,20}(?:标题|正文|表头|公式|字体)|\b(?:continue|resume|previous|revise|edit it)\b/i.test(text)
}

function hasOfficeAttachment(files: OfficeTask['attachments']): boolean {
    return Array.isArray(files) && files.some(item => file.test(item?.name ?? item?.path ?? '') ||
        /^application\/(?:pdf|vnd\.openxmlformats-officedocument\.)/i.test(item?.type ?? item?.mimeType ?? ''))
}

function officeIntent({ text, attachments, history }: OfficeTask): 'read' | 'write' | undefined {
    const input = hasOfficeAttachment(attachments) || file.test(text)
    const explicit = format.test(text.replace(/\.(?:docx|xlsx|pptx|pdf)\b/gi, ''))
    if (input || explicit) {
        if (!input && /不(?:要|用|需要)(?:生成|导出|制作)?\s*(?:word|excel|pptx?|pdf|docx|xlsx)|\bno (?:word|excel|pptx?|pdf|docx|xlsx)\b/i.test(text)) return
        if (writing.test(text)) return 'write'
        if (input || reading.test(text)) return 'read'
        // A question about a format is not itself a request for a deliverable.
        if (/是什么|怎么用|如何使用|区别|支持吗|\b(?:what is|how to use)\b/i.test(text)) return
        return 'write'
    }
    if (!history || (text && !needsOfficeHistory(text))) return
    // Inspect user-visible text and attachment metadata only, never extracted bodies or tool payloads.
    let followUp = text
    for (let i = history.length - 1; i >= 0; --i) {
        const message = history[i]
        if (message.role !== 'user') continue
        const previous = typeof message.content === 'string' ? message.content : message.content
            .filter(part => part?.type === 'text').map(part => part.text).join(' ')
        const intent = officeIntent({ text: previous, attachments: message.metadata?.attachments })
        if (intent) return writing.test(followUp) ? 'write' : reading.test(followUp) ? 'read' : intent
        if (!needsOfficeHistory(previous)) break
        if (!writing.test(followUp) && !reading.test(followUp)) followUp = previous
    }
}

/** Describe only the admitted Office branch; invocation contracts stay in tools. */
export function buildOfficeExecutionPrompt(profile: string, registry: { has(name: string): boolean }, skills: readonly ExternalSkill[], task?: OfficeTask): string {
    const intent = task ? officeIntent(task) : 'write'
    if (!intent) return ''
    if (intent === 'read' || profile !== 'general' || !registry.has('office_document'))
        return registry.has('office_inspect')
            ? '\n\n## Office reading\nPrefer office_inspect({path}) for DOCX/XLSX/PPTX/PDF; use it when read_file yields no text, not handwritten ZIP/XML extraction. PPT notes use target=notes; Excel includes saved formula caches. Page by contentPage.hasMore/nextOffset with expectedHash; warnings/documentComplete bound coverage. Partial text is neither full content nor visual verification.'
            : '';
    return '\n\n## Office delivery\n' + [
        registry.has('get_skill') && skills.some(skill => skill.enabled && skill.name.toLowerCase() === 'aether-office')
            ? 'Read aether-office with get_skill first. 只协调者读总览即可；实际生成者按负责格式读取参考，独立参考同批读取。' : 'Use the actual office_document contract and receipts.',
        registry.has('office_environment') ? 'office_environment({}) diagnoses only; do not guess dependency paths or read other apps’ private dependencies. Installation is not successful rendering.' : '',
        '用原生 Office 工具，不启动 WPS/COM/LibreOffice、预览服务或手写生成脚本。项目截图可用已有启动命令。已要求制作时不再求导出确认。',
        '已有共享草稿就直接复用，仅读分工与共同事实；缺失或冲突才定点补读。',
        registry.has('write_file') ? '仅在用户明确要求办公格式时，没有草稿的新建任务才在本任务临时目录写一份 Markdown 草稿（draft.md），明确格式、用途、结构、来源与待补数据，只写成品内容。用户明确要求的多个格式共用此稿；草稿不默认交付，也不另等用户批准；已有文档单点修订可直接精确编辑。' : '',
        '按指定格式逐一用 office_document 创建；同文件操作串行并用最新 hash。',
        registry.has('office_inspect') ? '多个独立成品用一次office_inspect({files:[{path,expectedHash},…]})检查，按每项warnings/分页核对，不逐文件多轮；必要技能参考也同轮提交。' : '',
        'PPT先读格式参考，按受众与内容设计。产品介绍优先利用已有真实画面；需取材时先把已核实事实写入共享草稿，再运行项目取真实截图；浏览器长过程可能裁剪旧工具结果，取材后从草稿续做，仅补素材路径，不从头重读来源。取到支撑页面的关键画面即结束取材，不扩成测试。保留可编辑正文、表格和图表，不把文件清单、命令和测试脚本搬成正文。逐页与全篇检查视觉表达，不能只检查无溢出。',
        '用户明确要求 Excel 且小型多表内容已定、能完整输出时，一次create提交全部表；仅内容过大或新增表时append_sheets，按输出容量每批1–4张，不把少量短表强拆为多轮。',
        registry.has('subagent_start') ? '多种明确格式按收益决定是否委派，先共享草稿，每个成品一人生成并核验，回报路径/hash/未验项。' : '',
        '续改沿用已定格式；仅补主题不重问格式。缺项标待补，不擅自扩篇。',
        '无共享材料先看 README，材料够用就生成。不重复调研或扩成项目审计；既有测试注明来源与未重跑，不虚构实测。',
        '概览说明用途、操作、模块、运行方式、来源和限制，不加无关指标。',
        '生成后核对实际要求：Excel重算与关键公式，Word/PPT正文、表格和页容量。有同版本可信校验回执就复用；结构检查不等于视觉验收。发现具体错误才修正，修订Excel后按最新hash重算，再复核受影响部分。通过即停止，不整包重建已通过文件或扩展无关验证。',
        registry.has('workbench_render')
            ? '版式验收用workbench_render看各格式实际画面；同一expectedHash按pageCount覆盖，截图成功不等于验收通过。Word/Excel是内容区域，非打印页。每页看完在普通回复记“文件名@hash前8位｜页码｜通过或具体问题”，勿只留在思考里；图片清理不使结论失效。集中修正后只复核受影响页，通过即交付。非视觉模型、客户端未连接或渲染失败等无法看图须明确未验。'
            : '当前未提供幻灯片画面工具，PPT视觉验收需明确标记未完成；内容或结构通过不能代替逐页实际检查。',
        '生产成品不做异常测试；提前确定命名，不为改目录/文件名重发presentation、workbook或markdown。'
            + (registry.has('write_file') ? '确需换位置用write_file.copyFrom:{path,expectedHash}，源版本取最新成功回执，复制真实字节并核对hash，不重新生成。' : ''),
        registry.has('deliver_files') ? '草稿→生成→必要校验/修正→登记交付→收敛计划→最终答复。按回执原路径直接deliver_files登记，无需另建交付目录，成功后再称交付，不重复列同文件下载链接。' : '',
    ].filter(Boolean).join('\n');
}
