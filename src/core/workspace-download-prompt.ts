/** Shared download contract for transmitted and accounted prompt text. */
export function buildWorkspaceDownloadPrompt(sessionId: string, rendering: 'links' | 'cards' = 'links'): string {
  const examplePath = '资料/项目说明 初稿.md'
  const query = new URLSearchParams({ sessionId, path: examplePath }).toString()
  return (rendering === 'cards' ? 'Work 用 deliver_files 登记的媒体/Office 卡片已提供预览和下载，正文只写摘要，不重复贴下载链接或卡片图片。\\n' : '')
    + '下载链接使用 HTTP Markdown 链接，path 取相对主工作区的 /-分隔路径并用 URLSearchParams 编码（禁止 file:// 或 ../）。示例：'
    + `[项目说明 初稿.md](/api/v1/workspace/file/download?${query})`
}
