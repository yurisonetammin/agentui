import type { ThreadEntry } from './types'

const MAX_TAGS = 12
const MAX_TAG_LENGTH = 24

export function normalizeThreadTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const tags: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const tag = item.trim().slice(0, MAX_TAG_LENGTH)
    if (!tag) continue
    const key = tag.toLocaleLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

export function normalizeStoredThread<T extends ThreadEntry>(thread: T): T {
  return {
    ...thread,
    status: 'idle',
    lastError: null,
    tags: normalizeThreadTags(thread.tags),
    pinned: thread.pinned === true,
    archived: thread.archived === true,
  }
}
