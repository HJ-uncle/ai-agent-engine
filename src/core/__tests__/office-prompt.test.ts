import { describe, expect, it } from 'vitest'
import { DEFAULT_MARKDOWN_ARTIFACT_RULE } from '../artifact-format-prompt.js'
import { buildOfficeExecutionPrompt, needsOfficeHistory } from '../office-prompt.js'

describe('office prompt capability evidence', () => {
  const registry = (...names: string[]) => ({ has: (name: string) => names.includes(name) })
  it('mentions environment diagnostics only when actually admitted with Work office capabilities', () => {
    expect(buildOfficeExecutionPrompt('general', registry('office_document', 'office_environment'), [])).toContain('office_environment({})')
    expect(buildOfficeExecutionPrompt('general', registry('office_document'), [])).not.toContain('office_environment')
    expect(buildOfficeExecutionPrompt('general', registry('office_environment'), [])).toBe('')
    expect(buildOfficeExecutionPrompt('code', registry('office_document', 'office_environment'), [])).toBe('')
  })
  it.each(['general', 'code'])('guides %s readonly handoff inspection without advertising unavailable mutation APIs', profile => {
    const prompt = buildOfficeExecutionPrompt(profile, registry('office_inspect'), [])
    expect(prompt).toContain('office_inspect({path})')
    expect(prompt).toContain('target=notes')
    expect(prompt).toContain('contentPage.hasMore/nextOffset')
    expect(prompt).toContain('expectedHash')
    expect(prompt).not.toContain('office_document')
    expect(prompt).not.toContain('office_environment')
    expect(prompt).not.toContain('get_skill')
    expect(buildOfficeExecutionPrompt(profile, registry('read_file'), [])).toBe('')
  })
  it('requires an internal draft only when file writing is available and closes delivery only when admitted', () => {
    const prompt = buildOfficeExecutionPrompt('general', registry('office_document', 'write_file', 'deliver_files'), [])
    expect(prompt).not.toContain(DEFAULT_MARKDOWN_ARTIFACT_RULE)
    expect(prompt).not.toContain('office_inspect')
    expect(prompt).toContain('draft.md')
    expect(prompt).toContain('草稿→生成→必要校验/修正→登记交付→收敛计划→最终答复')
    expect(prompt).toContain('不重复列同文件下载链接')
    expect(prompt).toContain('已有共享草稿就直接复用')
    expect(prompt).toContain('同版本可信校验回执就复用')
    expect(prompt).toContain('修订Excel后按最新hash重算')
    const limited = buildOfficeExecutionPrompt('general', registry('office_document'), [])
    expect(limited).not.toContain('draft.md')
    expect(limited).not.toContain('deliver_files')
    expect(limited).toContain('已有共享草稿就直接复用')
  })

  const full = registry('office_document', 'office_inspect', 'write_file', 'deliver_files')
  it.each(['你好', '写一份项目报告', '做个表格', '保存成 overview.md', 'fix word wrap', 'PDF 是什么', '不要生成 Word，给我 Markdown', ''])('skips Office for %s', text => {
    expect(needsOfficeHistory(text)).toBe(false)
    expect(buildOfficeExecutionPrompt('general', full, [], { text, attachments: [{ name: 'test.csv' }] })).toBe('')
  })
  it.each(['导出为 Word', '生成报告.pdf', '做个演示文稿', '打印版', '电子表格文件', '可编辑办公文件', 'Create an XLSX'])('preserves delivery for %s', text => {
    const prompt = buildOfficeExecutionPrompt('general', full, [], { text })
    expect(prompt).toContain('Office delivery')
    expect(prompt).toContain('office_inspect({files:')
    expect(prompt).not.toContain(DEFAULT_MARKDOWN_ARTIFACT_RULE)
    expect(buildOfficeExecutionPrompt('code', full, [], { text })).not.toContain('Office delivery')
  })
  it.each(['分析这份 PDF', '给 PDF 做个总结', '读一下项目.docx', 'extract notes from deck.pptx'])('uses inspection only for %s', text => {
    const prompt = buildOfficeExecutionPrompt('general', full, [], { text })
    expect(prompt).toContain('Office reading')
    expect(prompt).not.toContain('office_document')
    expect(buildOfficeExecutionPrompt('general', registry('office_document'), [], { text })).toBe('')
  })
  it.each([{ name: 'a.XLSX' }, { name: 'upload', type: 'application/pdf' }])('uses attachment metadata for inspection and edits', attachment => {
    const attachments = [attachment]
    expect(buildOfficeExecutionPrompt('general', full, [], { text: '总结', attachments })).toContain('Office reading')
    expect(buildOfficeExecutionPrompt('general', full, [], { text: '改一下标题', attachments })).toContain('Office delivery')
  })
  it('inherits only a contiguous user task, including a regeneration with no new query', () => {
    const history = [{ role: 'user' as const, content: [{ type: 'text', text: '做一份PPT' }] }]
    expect(needsOfficeHistory('继续修改第2页')).toBe(true)
    for (const text of ['', '继续修改第2页', '做这个项目的']) {
      expect(buildOfficeExecutionPrompt('general', full, [], { text, history })).toContain('Office delivery')
    }
    expect(buildOfficeExecutionPrompt('general', full, [], { text: '解释这段代码', history })).toBe('')
    expect(buildOfficeExecutionPrompt('general', full, [], { text: '继续', history: [...history,
      { role: 'user', content: '解释代码' }, { role: 'tool', content: 'a.xlsx' }] })).toBe('')
    expect(buildOfficeExecutionPrompt('general', full, [], { text: '', history: [
      { role: 'user', content: '总结', metadata: { attachments: [{ name: '原文.pdf' }] } }] })).toContain('Office reading')
  })
})
