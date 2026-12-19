export type MemoryKind = 'architecture' | 'convention' | 'decision' | 'todo'

export const MEMORY_KINDS: readonly MemoryKind[] = ['architecture', 'convention', 'decision', 'todo']
export const MAX_MEMORY_LENGTH = 4_000

export interface ProjectMemory {
  id: string
  projectId: string
  kind: MemoryKind
  body: string
  source: string
  createdAt: number
  updatedAt: number
  enabled: boolean
  /** True for an automatically suggested item; it stays disabled until the user approves it. */
  candidate?: boolean
}

/**
 * Credential shapes that are never stored: key/secret/password assignments, private key blocks,
 * vendor token prefixes, bearer/basic headers and connection-string passwords. This is a shape
 * check — ordinary terms such as “Token 用量” or "token count" do not match because no `:`/`=`
 * assignment follows the word.
 */
const SECRET_PATTERNS: RegExp[] = [
  /(?:api[_-]?key|secret|token|password|passwd|pwd|access[_-]?key|client[_-]?secret|private[_-]?key)\s*[:=]\s*["']?[^\s"',;]{3,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/,
  /\bauthorization\s*[:=]\s*["']?(?:bearer|basic|token)\s+[^\s"']{6,}/i,
  /\b(?:x-api-key)\s*[:=]\s*[^\s"']{6,}/i,
  /password\s*=\s*[^\s;"']{4,}.*(data source|server|host)\s*=/i,
]

export function memoryHasSecret(body: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(body))
}

export function isMemoryKind(value: unknown): value is MemoryKind {
  return MEMORY_KINDS.includes(value as MemoryKind)
}

/** The rules every new and edited memory goes through; nothing is shortened silently. */
export function validateMemoryBody(body: string): string {
  const text = body.replace(/\r\n/g, '\n').trim()
  if (!text) throw new Error('记忆正文不能为空')
  if (text.length > MAX_MEMORY_LENGTH) throw new Error(`单条记忆不能超过 ${MAX_MEMORY_LENGTH} 字（现在 ${text.length} 字），没有截短也没有保存`)
  if (memoryHasSecret(text)) throw new Error('这条内容像是密钥或凭证，没有保存')
  return text
}

export function normalizeMemoryDraft(input: {
  projectId: string
  kind: MemoryKind
  body: string
  source?: string
  candidate?: boolean
  now?: number
}): ProjectMemory {
  const now = input.now ?? Date.now()
  const body = validateMemoryBody(input.body)
  if (!input.projectId.trim()) throw new Error('缺少项目')
  if (!isMemoryKind(input.kind)) throw new Error('记忆类型无效')
  return {
    id: `mem-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    projectId: input.projectId,
    kind: input.kind,
    body,
    source: (input.source ?? '手动').slice(0, 80),
    createdAt: now,
    updatedAt: now,
    enabled: !input.candidate,
    ...(input.candidate ? { candidate: true } : {}),
  }
}

export function memoryPreview(records: readonly ProjectMemory[], limit = 1_200): { text: string; omitted: number } {
  const enabled = records.filter((record) => record.enabled && !record.candidate)
  const lines: string[] = []
  let used = 0
  let omitted = 0
  for (const record of enabled) {
    const line = `- [${record.kind}] ${record.body}`
    if (used + line.length > limit) {
      omitted += 1
      continue
    }
    lines.push(line)
    used += line.length + 1
  }
  return {
    text: lines.length ? `项目记忆（可从草稿里删掉）：\n${lines.join('\n')}` : '',
    omitted,
  }
}

const CUE = /(约定|规范|必须|不要|应当|应该|注意|架构|决定|决策|待办|TODO|后续|建议|原则|默认|禁止)/i

/**
 * Pull candidate memories out of text the user explicitly chose (a reply, a note). Only list items
 * and short sentences with a project cue are suggested; each is a *candidate* that stays disabled
 * until the user approves it. Lines over the length limit are counted, never shortened.
 */
export function extractMemoryCandidates(text: string, options: { limit?: number } = {}): { items: string[]; skippedTooLong: number } {
  const limit = options.limit ?? 12
  const seen = new Set<string>()
  const items: string[] = []
  let skippedTooLong = 0
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '').trim()
    if (line.length > MAX_MEMORY_LENGTH) skippedTooLong += 1
    if (line.length < 6 || line.length > MAX_MEMORY_LENGTH || !CUE.test(line)) continue
    const key = memoryKey(line)
    if (seen.has(key)) continue
    seen.add(key)
    items.push(line)
    if (items.length >= limit) break
  }
  return { items, skippedTooLong }
}

/** Canonical form used to detect a candidate that already exists (as active memory or candidate). */
export function memoryKey(body: string): string {
  return body.replace(/\s+/g, ' ').trim().toLowerCase()
}
