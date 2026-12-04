import type { TimelineItem } from './types'

const SESSION_PREFIX = /^session(?::(.*))?$/i
const SESSION_TOKEN = /@session:([A-Za-z0-9_-]+)/g

export function parseSessionMentionQuery(raw: string): string | null {
  const match = SESSION_PREFIX.exec(raw)
  if (!match) return null
  return match[1] ?? ''
}

export function formatSessionMention(threadId: string): string {
  return `@session:${threadId}`
}

export interface SessionMentionCandidate {
  id: string
  title: string
  harness: string
  archived?: boolean
}

export function filterSessionMentions<T extends SessionMentionCandidate>(
  threads: readonly T[],
  query: string,
  currentThreadId: string | null,
): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return threads
    .filter((thread) => thread.id !== currentThreadId && thread.archived !== true)
    .filter((thread) => {
      if (terms.length === 0) return true
      const haystack = `${thread.title} ${thread.harness} ${thread.id}`.toLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
    .slice(0, 8)
}

export function buildSessionExcerpt(items: readonly TimelineItem[], limit = 1600): string {
  const lines: string[] = []
  for (const item of items) {
    if (item.role === 'user') {
      const text = item.text.replace(/\s+/g, ' ').trim()
      if (text) lines.push(`用户：${text}`)
    } else if (item.role === 'assistant') {
      const text = item.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n')
        .replace(/\s+/g, ' ')
        .trim()
      if (text) lines.push(`助手：${text}`)
    }
  }
  let excerpt = ''
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const next = excerpt ? `${lines[index]}\n${excerpt}` : lines[index]!
    if (next.length > limit) break
    excerpt = next
  }
  return excerpt || '（该会话还没有可引用的消息）'
}

export function expandSessionMentions(
  text: string,
  lookup: (threadId: string) => { title: string; excerpt: string } | null,
): string {
  return text.replace(SESSION_TOKEN, (token, threadId: string) => {
    const found = lookup(threadId)
    if (!found) return token
    const title = found.title.replace(/[\r\n<>"]/g, ' ').trim().slice(0, 80) || '未命名会话'
    return `${token}\n<session-context title="${title}">\n${found.excerpt}\n</session-context>`
  })
}
