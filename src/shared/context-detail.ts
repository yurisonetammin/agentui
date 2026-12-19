import type { ContextUsageInfo } from './types'

export interface ContextPresentation {
  usedLabel: string
  limitLabel: string
  remainingLabel: string
  percent: number | null
  note: string
}

/** Paths the user typed with @. They are local citations, not proof the engine read the file. */
export function localCitations(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/(^|\s)@([^\s@]+)/g)) {
    const path = match[2]
    if (path && !found.includes(path)) found.push(path)
  }
  return found
}

/** Engine-reported usage. A path typed in the composer is not evidence the engine read the file. */
export function presentContextUsage(info: ContextUsageInfo | null | undefined): ContextPresentation {
  if (!info || info.tokens === null || info.tokens === undefined) {
    const limit = info?.contextWindow
    return { usedLabel: '未提供', limitLabel: limit && Number.isFinite(limit) && limit > 0 ? limit.toLocaleString('zh-CN') : '未提供', remainingLabel: '未提供', percent: null, note: '引擎没有报告 Token。输入框里的路径不能当作已读取。' }
  }
  const window = info.contextWindow
  if (!Number.isFinite(window) || window <= 0) {
    return {
      usedLabel: info.tokens.toLocaleString('zh-CN'),
      limitLabel: '未提供',
      remainingLabel: '未提供',
      percent: null,
      note: '上限未知或为零，不计算百分比。',
    }
  }
  const percent = Number.isFinite(info.percent) && info.percent !== null
    ? Math.max(0, Math.min(100, info.percent))
    : Math.max(0, Math.min(100, Math.round((info.tokens / window) * 1000) / 10))
  return {
    usedLabel: info.tokens.toLocaleString('zh-CN'),
    limitLabel: window.toLocaleString('zh-CN'),
    remainingLabel: Math.max(0, window - info.tokens).toLocaleString('zh-CN'),
    percent,
    note: '来自引擎报告。工作台只记录你附上的引用，不把输入框文字当成已读文件。',
  }
}
