import type { TimelineItem } from './types'

export type SessionExportFormat = 'markdown' | 'html'

export interface SessionExportInput {
  title: string
  harness: string
  projectName?: string | null
  items: readonly TimelineItem[]
}

const TOOL_OUTPUT_LIMIT = 2_000

function stamp(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return ''
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
}

function clip(text: string, limit = TOOL_OUTPUT_LIMIT): string {
  const normalized = text.replace(/\r\n/g, '\n')
  if (normalized.length <= limit) return normalized
  return `${normalized.slice(0, limit)}\n…（已截断）`
}

function markdownBlock(text: string): string {
  return text.replace(/\r\n/g, '\n').trim()
}

function itemMarkdown(item: TimelineItem): string {
  if (item.role === 'user') {
    const images = item.images?.length ? `\n\n（附图 ${item.images.length} 张）` : ''
    return `## 用户 · ${stamp(item.timestamp)}\n\n${markdownBlock(item.text) || '（空消息）'}${images}`
  }
  if (item.role === 'notice') {
    const details = item.details ? `\n\n${markdownBlock(item.details)}` : ''
    return `## 通知 · ${item.kind} · ${stamp(item.timestamp)}\n\n${markdownBlock(item.text)}${details}`
  }
  if (item.role === 'change-summary') {
    return `## 变更 · ${stamp(item.timestamp)}\n\n变更了 ${item.changes.files} 个文件，+${item.changes.added} / −${item.changes.removed}`
  }
  const chunks: string[] = [`## 助手${item.model ? ` · ${item.model}` : ''} · ${stamp(item.timestamp)}`]
  for (const part of item.parts) {
    if (part.type === 'thinking') {
      const text = markdownBlock(part.text)
      if (text) chunks.push(`> ${text.replace(/\n/g, '\n> ')}`)
    } else if (part.type === 'text') {
      const text = markdownBlock(part.text)
      if (text) chunks.push(text)
    } else {
      const tool = item.toolCalls[part.toolCallId]
      if (!tool) continue
      chunks.push(`### 工具 · ${tool.name} · ${tool.status}\n\n\`\`\`\n${clip(tool.argsText || '')}\n\`\`\`\n\n\`\`\`\n${clip(tool.output || '')}\n\`\`\``)
    }
  }
  if (item.errorMessage) chunks.push(`**错误** ${item.errorMessage}`)
  if (item.usage) chunks.push(`Token ${item.usage.totalTokens.toLocaleString()}`)
  return chunks.join('\n\n')
}

export function timelineToMarkdown(input: SessionExportInput): string {
  const heading = [
    `# ${input.title.trim() || '未命名会话'}`,
    '',
    `- 引擎：${input.harness}`,
    input.projectName ? `- 项目：${input.projectName}` : '',
    `- 导出时间：${stamp(Date.now())}`,
  ].filter(Boolean).join('\n')
  const body = input.items.map(itemMarkdown).filter(Boolean).join('\n\n')
  return `${heading}\n\n${body}\n`
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function itemHtml(item: TimelineItem): string {
  if (item.role === 'user') {
    return `<article class="turn user"><h2>用户 · ${escapeHtml(stamp(item.timestamp))}</h2><pre>${escapeHtml(item.text)}</pre></article>`
  }
  if (item.role === 'notice') {
    return `<article class="turn notice"><h2>通知 · ${escapeHtml(item.kind)}</h2><p>${escapeHtml(item.text)}</p>${item.details ? `<pre>${escapeHtml(item.details)}</pre>` : ''}</article>`
  }
  if (item.role === 'change-summary') {
    return `<article class="turn change"><h2>变更</h2><p>${item.changes.files} 个文件，+${item.changes.added} / −${item.changes.removed}</p></article>`
  }
  const parts = item.parts.map((part) => {
    if (part.type === 'text' || part.type === 'thinking') {
      return `<pre class="${part.type}">${escapeHtml(part.text)}</pre>`
    }
    const tool = item.toolCalls[part.toolCallId]
    if (!tool) return ''
    return `<section class="tool"><h3>${escapeHtml(tool.name)} · ${escapeHtml(tool.status)}</h3><pre>${escapeHtml(clip(tool.output || tool.argsText))}</pre></section>`
  }).join('')
  return `<article class="turn assistant"><h2>助手${item.model ? ` · ${escapeHtml(item.model)}` : ''}</h2>${parts}</article>`
}

export function timelineToHtml(input: SessionExportInput): string {
  const title = input.title.trim() || '未命名会话'
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0 auto; max-width: 860px; padding: 32px 20px 64px; font: 14px/1.6 "Segoe UI", "Microsoft YaHei UI", sans-serif; color: #1c1f24; background: #f7f6f3; }
  h1 { font-size: 22px; margin: 0 0 8px; }
  .meta { color: #5c6560; margin-bottom: 24px; }
  article { background: #fff; border: 1px solid #e4e2dc; border-radius: 12px; padding: 14px 16px; margin: 0 0 12px; }
  article.user { background: #e7f3ee; }
  h2 { font-size: 13px; margin: 0 0 8px; color: #3d4a44; }
  pre { white-space: pre-wrap; word-break: break-word; margin: 0; font: 13px/1.55 Consolas, "Cascadia Mono", monospace; }
  .thinking { color: #5c6560; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p class="meta">${escapeHtml(input.harness)}${input.projectName ? ` · ${escapeHtml(input.projectName)}` : ''}</p>
${input.items.map(itemHtml).join('\n')}
</body>
</html>
`
}

export function exportTimeline(input: SessionExportInput, format: SessionExportFormat): string {
  return format === 'html' ? timelineToHtml(input) : timelineToMarkdown(input)
}

export function sessionExportFileName(title: string, format: SessionExportFormat): string {
  const safe = title.trim().replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'session'
  return `${safe}.${format === 'html' ? 'html' : 'md'}`
}
