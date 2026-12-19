import type { ImageAttachment } from './types'

export interface ComposerDraft {
  text: string
  images: ImageAttachment[]
  version: number
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = { text: '', images: [], version: 0 }

/** Images one prompt may carry (the composer, a restore and the share target all use this limit). */
export const MAX_PROMPT_IMAGES = 4

export type ComposerDraftMap = Map<string, ComposerDraft>

export interface SendCapture {
  key: string
  version: number
  text: string
  images: ImageAttachment[]
  behavior?: 'steer' | 'followUp'
}

export function projectDraftKey(projectId: string): string {
  return `project:${projectId}`
}

export function isProjectDraftKey(key: string): boolean {
  return key.startsWith('project:')
}

export function composerDraftKey(threadId: string | null, projectId: string | null): string | null {
  if (threadId) return threadId
  if (projectId) return projectDraftKey(projectId)
  return null
}

export function readComposerDraft(drafts: ComposerDraftMap, key: string | null): ComposerDraft {
  if (!key) return EMPTY_COMPOSER_DRAFT
  return drafts.get(key) ?? EMPTY_COMPOSER_DRAFT
}

export function draftHasContent(draft: ComposerDraft | undefined): boolean {
  return Boolean(draft && (draft.text.length > 0 || draft.images.length > 0))
}

export function writeComposerDraft(drafts: ComposerDraftMap, key: string, draft: ComposerDraft): ComposerDraftMap {
  const next = new Map(drafts)
  next.set(key, draft)
  return next
}

function sameSendPayload(current: ComposerDraft, capture: SendCapture): boolean {
  if (current.text !== capture.text || current.images.length !== capture.images.length) return false
  return current.images.every((image, index) => image.id === capture.images[index]?.id && image.data === capture.images[index]?.data)
}

export function editComposerDraft(
  drafts: ComposerDraftMap,
  key: string,
  update: (draft: ComposerDraft) => Pick<ComposerDraft, 'text' | 'images'>,
): ComposerDraftMap {
  const current = drafts.get(key) ?? EMPTY_COMPOSER_DRAFT
  const nextDraft = update(current)
  const changed = nextDraft.text !== current.text || nextDraft.images !== current.images
  return writeComposerDraft(drafts, key, {
    text: nextDraft.text,
    images: nextDraft.images,
    version: changed ? current.version + 1 : current.version,
  })
}

export function captureSend(
  drafts: ComposerDraftMap,
  key: string,
  behavior?: 'steer' | 'followUp',
): SendCapture | null {
  const draft = drafts.get(key)
  if (!draft) return null
  if (!draft.text.trim() && draft.images.length === 0) return null
  return {
    key,
    version: draft.version,
    text: draft.text,
    images: draft.images,
    behavior,
  }
}

/** Drop a draft only when it is still the same revision and the same text that was submitted. Blanking keeps the revision so the next edit cannot reuse it. */
export function clearSubmittedDraft(drafts: ComposerDraftMap, capture: SendCapture, alsoKeys: readonly string[] = []): ComposerDraftMap {
  let next = drafts
  for (const key of [capture.key, ...alsoKeys]) {
    const current = next.get(key)
    if (!current || current.version !== capture.version || !sameSendPayload(current, capture)) continue
    next = new Map(next)
    next.set(key, { text: '', images: [], version: current.version })
  }
  return next
}

export interface HeldSend {
  id: string
  /** The exact snapshot that was not delivered: composer key, revision, text and images. */
  capture: SendCapture
  /** Thread the snapshot was for; null when it failed before any thread existed. */
  targetThreadId: string | null
  /** Project of the target; also the project draft key when there is no thread yet. */
  projectId: string | null
  /** Composer key the item is listed with: the thread id or the project draft key. */
  targetKey: string
  failedAt: number
  /** Re-send attempts made so far; the item leaves the list only when one succeeds. */
  attempts: number
  lastError: string | null
}

export interface HeldTarget {
  threadId: string | null
  projectId: string | null
  key: string
}

function sameSnapshot(a: SendCapture, b: SendCapture): boolean {
  return a.key === b.key && a.version === b.version && a.text === b.text && a.images.length === b.images.length && a.images.every((image, index) => image.id === b.images[index]?.id && image.data === b.images[index]?.data)
}

/** A snapshot is held once however often its send fails; the latest error replaces the older one. */
export function holdFailedSend(held: readonly HeldSend[], capture: SendCapture, target: HeldTarget, error: string, now = Date.now()): HeldSend[] {
  if (held.some((item) => sameSnapshot(item.capture, capture))) return held.map((item) => (sameSnapshot(item.capture, capture) ? { ...item, lastError: error } : item))
  const base = `hold-${now.toString(36)}`
  let id = base
  let suffix = 1
  while (held.some((item) => item.id === id)) id = `${base}-${suffix++}`
  return [...held, { id, capture, targetThreadId: target.threadId, projectId: target.projectId, targetKey: target.key, failedAt: now, attempts: 0, lastError: error }]
}

export function heldForTarget(held: readonly HeldSend[], keys: ReadonlyArray<string | null>): HeldSend[] {
  const wanted = new Set(keys.filter((key): key is string => Boolean(key)))
  return held.filter((item) => wanted.has(item.targetKey))
}

export function markRetryStarted(held: readonly HeldSend[], id: string): HeldSend[] {
  return held.map((item) => (item.id === id ? { ...item, attempts: item.attempts + 1, lastError: null } : item))
}

export function markRetryFailed(held: readonly HeldSend[], id: string, error: string): HeldSend[] {
  return held.map((item) => (item.id === id ? { ...item, lastError: error } : item))
}

/** Only a successful re-send, or an explicit "restore to draft", removes a held snapshot. */
export function removeHeldSend(held: readonly HeldSend[], id: string): HeldSend[] {
  return held.filter((item) => item.id !== id)
}

/** Whether the snapshot fits into its target draft next to what is typed there now. */
export function canRestoreHeld(drafts: ComposerDraftMap, item: HeldSend, maxImages = MAX_PROMPT_IMAGES): { ok: boolean; reason: string | null } {
  const current = drafts.get(item.targetKey) ?? EMPTY_COMPOSER_DRAFT
  if (current.images.length + item.capture.images.length > maxImages) {
    return { ok: false, reason: `草稿里已有 ${current.images.length} 张图片，放不下这条的 ${item.capture.images.length} 张（每条消息最多 ${maxImages} 张）。可先移走几张图片，或直接重新发送。` }
  }
  return { ok: true, reason: null }
}

/**
 * "Restore to draft": the held text and images go back into the composer of their target. A draft
 * the user is writing there is kept — the text is appended after it — never replaced.
 */
export function restoreHeldToDraft(drafts: ComposerDraftMap, item: HeldSend, maxImages = MAX_PROMPT_IMAGES): ComposerDraftMap {
  if (!canRestoreHeld(drafts, item, maxImages).ok) return drafts
  const current = drafts.get(item.targetKey) ?? EMPTY_COMPOSER_DRAFT
  const text = current.text.trim() ? (item.capture.text.trim() ? `${current.text}\n\n${item.capture.text}` : current.text) : item.capture.text
  return writeComposerDraft(drafts, item.targetKey, { text, images: [...current.images, ...item.capture.images], version: current.version + 1 })
}

/** Move an unsent new-task draft onto the thread created by the first successful send. */
export function migrateProjectDraft(drafts: ComposerDraftMap, projectId: string, threadId: string): ComposerDraftMap {
  const from = projectDraftKey(projectId)
  if (from === threadId) return drafts
  const source = drafts.get(from)
  if (!source) return drafts
  const next = new Map(drafts)
  next.delete(from)
  const dest = next.get(threadId)
  if (!draftHasContent(dest)) next.set(threadId, source)
  return next
}

export function blankProjectDraft(drafts: ComposerDraftMap, projectId: string): ComposerDraftMap {
  const next = new Map(drafts)
  next.delete(projectDraftKey(projectId))
  return next
}
