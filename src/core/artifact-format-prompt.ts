/**
 * Shared format selection lives in the common protocol, not the Office workflow.
 */
export const DEFAULT_MARKDOWN_ARTIFACT_RULE = [
  '输出格式选择：用户未明确指定 Word/DOCX、Excel/XLSX、PPT/PPTX 或 PDF 时，普通回答与报告直接用 Markdown 正文；仅明确要求文件且未指定格式时默认用 UTF-8 Markdown 文件（`.md`）。',
  '表格默认使用 Markdown 表格；只有用户明确要求 Excel/XLSX 或电子表格文件时才创建 Excel。不要把“文档/报告/方案/说明”这些词单独当成 Office 格式要求。',
  '只有用户明确指定上述办公格式、给出对应模板，或明确要求打印版/演示文稿/可编辑办公文件时，才加载或调用 office_document；未指定办公格式的任务不要先写办公草稿再转换。用户明确给出的其他扩展名或格式继续按用户要求处理。',
].join('\n')
