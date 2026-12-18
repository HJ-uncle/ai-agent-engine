import { describe, expect, it } from 'vitest'
import { CODE_AGENT_EXECUTION_PROMPT } from '../code-agent-prompt.js'
import { FINALIZATION_PROMPT } from '../agent-loop/finalization.js'
import { buildExecutionProtocol } from '../execution-protocol.js'

describe('Code Agent execution prompt', () => {
  it('limits automatic delivered-image cards to Work and retains Code Markdown images', () => {
    const tools = { list: () => [{ name: 'deliver_files', description: 'Deliver', parameters: {} }] }
    const work = buildExecutionProtocol(tools, 'general'), code = buildExecutionProtocol(tools, 'code')
    expect(work).toContain('Work displays cards only for registered images, audio/video media and Office documents (DOCX/XLSX/PPTX/PDF)')
    expect(work).toContain('do not duplicate those cards or repeat their download links in final Markdown')
    expect(work).toContain('Plain text/Markdown/HTML files do NOT render as cards')
    expect(work).toContain('always include a clickable workspace file link/path')
    expect(code).not.toContain('do not duplicate those cards')
    expect(code).not.toContain('Work displays')
    expect(code).toContain('Code final prose must embed real final images in Markdown')
    expect(code).toContain('Keep referenced files')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('登记不代替正文插图')
    expect(buildExecutionProtocol({ list: () => [] }, 'general')).not.toContain('Work displays')
  })
  it('leaves planning and delegation optional while respecting authorization and conflicts', () => {
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('自主选择工作方式，包括是否制定计划或委派')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('明确的实施请求直接推进')
    expect(CODE_AGENT_EXECUTION_PROMPT).not.toMatch(/EXPLORE → PLAN|确认后再动手|主动委派|多方案必须编号|### Task plan/)
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('不可逆操作须明确授权')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('不覆盖他人改动')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('用户要求“先给方案”“只读”或“不要改代码”时')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('没有新鲜验证证据时，不得声称“已完成”')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('用户明确要求和适用的项目规则决定任务范围')
    expect(CODE_AGENT_EXECUTION_PROMPT).not.toContain('remember')
    expect(CODE_AGENT_EXECUTION_PROMPT).not.toContain('recall')
  })

  it('keeps exploration, subagent handoff and failure handling explicit', () => {
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('子 Agent 不继承完整会话')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('文件路径、行号、结论、未核实项和下一步')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('只读子 Agent')
  })

  it('retains Code-specific workspace, delegation, browser sharing and verification boundaries', () => {
    for (const rule of ['.ae/plans/', '.ae/tmp/', '.ae/logs/', '.ae/openspec/changes/', '.ae/brainstorm/',
      '用户范围同样约束计划、交接、报告和临时工件', '不搬项目自身 uploads/data/docs',
      'builtinRole=research严格只读', 'executor完成实际修改', 'general处理混合工作', '独立子任务可在同一轮发起',
      '不重派同一探索绕预算', '不重做已验证实现', '新成功 runId',
      '添加到当前会话', '不要重复打开同一地址代替用户现有页面',
      '最小复现', '诊断不支持不等于通过', '脚本语法错误不等于产品缺陷']) {
      expect(CODE_AGENT_EXECUTION_PROMPT).toContain(rule)
    }
  })

  it('keeps cross-tool recovery in the shared protocol; call syntax belongs to tool definitions', () => {
    const common = buildExecutionProtocol({ list: () => ['execute_cmd', 'browser_tabs', 'search_history']
      .map(name => ({ name, description: name, parameters: {} })) })
    for (const marker of ['search_history', 'Do not repeat an action with unknown outcome', 'Use errors/stdout/stderr/exit codes', 'not identical retries']) {
      expect(common).toContain(marker)
    }
    expect(common).toContain('Run services/watchers in supported background jobs')
    expect(common).toContain('editing pages/coordinates')
    expect(CODE_AGENT_EXECUTION_PROMPT).not.toContain('operationPerformed')
  })

  it('requires evidence without prescribing a handoff format or report', () => {
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('按用户需求和实际影响选择篇幅、结构和细节')
    expect(CODE_AGENT_EXECUTION_PROMPT).not.toMatch(/30\s*行|包含四部分|\.ae\/reports\/|单段不超过|纯内部改动明说/)
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('主成果与子任务分别核对')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('只写实际执行过的检查、测试及通过数')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('计划、建议和预测不计入已完成')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('失败项也必须列出')
    expect(FINALIZATION_PROMPT).toContain('只根据已有证据收尾')
    expect(FINALIZATION_PROMPT).toContain('没有执行就写“未执行”')
    expect(FINALIZATION_PROMPT).toContain('不要输出整段日志或隐藏思考')
  })

  it('separates plain Q&A from implementation delivery and reports degraded retrieval honestly', () => {
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('普通问答、能力介绍直接回答')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('自动降级切换方案')
    expect(CODE_AGENT_EXECUTION_PROMPT).toContain('降级影响结论完整性，须如实简短说明')
    expect(CODE_AGENT_EXECUTION_PROMPT).not.toContain('静默处理')
  })
})
