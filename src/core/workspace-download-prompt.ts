/** Shared download contract for transmitted and accounted prompt text. */
export function buildWorkspaceDownloadPrompt(_sessionId: string, rendering: 'links' | 'cards' = 'links'): string {
  return (rendering === 'cards'
    ? 'Work 仅对已用 deliver_files 登记的生成图、音视频媒体及 Office/PDF（doc/docx/pdf/ppt/pptx/xls/xlsm/xlsx）显示文末卡片；正文写简洁摘要与要点，不重复贴这些文件的纯裸文件名列表。其余文件（如 .csv/.tsv/.md/.mdx/.html/.txt/.png/.jpg/.jpeg/.gif/.webp/.avif/.svg、代码与压缩包等）不出卡片，请在正文“重点交付物”中用可点击路径明确列出。\n'
    : '')
    + '引用工作区文件时直接用行内代码写路径（如 `src/app.ts:42` 或 `报告.md`）或相对 Markdown 链接（如 `[打开 HTML](./outputs/demo.html)`），客户端会自动渲染为可点击入口；无需手拼 `file://` 或 HTTP 下载链接。'
}
