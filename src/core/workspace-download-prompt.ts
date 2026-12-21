/** Shared download contract for transmitted and accounted prompt text. */
export function buildWorkspaceDownloadPrompt(_sessionId: string, rendering: 'links' | 'cards' = 'links'): string {
  return (rendering === 'cards'
    ? 'Work 用 deliver_files 登记的媒体/Office 卡片已提供预览和下载，正文只写 3–5 行核心结论，不重复贴下载链接、卡片图片或展开大段明细表格。\n'
    : '')
    + '引用工作区文件时直接用行内代码写路径（如 `src/app.ts:42` 或 `报告.md`），客户端会自动渲染为可点击入口；无需手拼 `file://` 或 HTTP 下载链接。'
}
