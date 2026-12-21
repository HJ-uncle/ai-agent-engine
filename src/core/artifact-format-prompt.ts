/**
 * Shared format selection lives in the common protocol, not the Office workflow.
 */
export const DEFAULT_MARKDOWN_ARTIFACT_RULE = [
  '输出格式：未明确要求 Word/DOCX、Excel/XLSX、PPT/PPTX 或 PDF 时，报告与表格默认用 Markdown（要求落文件且未指定格式时用 `.md`），不要把“文档/报告/方案”当成 Office 要求。',
  '仅当用户明确指定办公格式、提供对应模板或要求打印版/演示文稿时，才调用 office_document。',
].join('\n')
