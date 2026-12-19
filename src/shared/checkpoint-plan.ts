/**
 * Round-4 checkpoint manifest model.
 *
 * Every path a checkpoint knows about carries the real on-disk state before and after the turn:
 * presence (bytes / empty / missing / read-failed / unsupported / uncaptured), byte length, the
 * SHA-256 of the raw bytes and the entry type. "Missing", "empty", "could not be read" and "never
 * captured" are different facts and must never be inferred from each other. Nothing here touches
 * the disk; the main process fills these records and uses the pure helpers to plan a restore.
 */
export type FilePresence = 'bytes' | 'empty' | 'missing' | 'read-failed' | 'unsupported' | 'uncaptured'
export type FileEntryType = 'file' | 'directory' | 'symlink' | 'other'

export interface FileVersion {
  presence: FilePresence
  /** Byte length for bytes / empty / unsupported, 0 otherwise. */
  bytes: number
  /** SHA-256 of the raw bytes for bytes / empty (empty file = digest of zero bytes), otherwise null. */
  sha256: string | null
  type: FileEntryType | null
}

export type ChangeKind = 'modify' | 'add' | 'delete' | 'rename' | 'unchanged'
export type ChangeOrigin = 'committed' | 'staged' | 'unstaged' | 'untracked' | 'turn' | 'clean'

export interface CheckpointFileRecord {
  /** Repository-relative path with forward slashes. */
  path: string
  /** Source path when Git reported a rename; `path` is then the destination. */
  oldPath?: string | null
  kind: ChangeKind
  origin: ChangeOrigin
  before: FileVersion
  after: FileVersion
  /** Listed but not restorable. The reason is shown to the user (敏感配置、二进制、超限、读取失败、未捕获…). */
  skipped?: string
}

export interface RestoreEntry {
  path: string
  action: 'restore' | 'delete' | 'none' | 'blocked'
  reason?: string
}

export const MISSING_VERSION: FileVersion = Object.freeze({ presence: 'missing', bytes: 0, sha256: null, type: null }) as FileVersion

export function failedVersion(presence: 'read-failed' | 'unsupported' | 'uncaptured', type: FileEntryType | null = null, bytes = 0): FileVersion {
  return { presence, bytes, sha256: null, type }
}

export function isCaptured(version: FileVersion): boolean {
  return version.presence === 'bytes' || version.presence === 'empty'
}

/** True when both versions describe exactly the same on-disk fact. */
export function sameVersion(a: FileVersion, b: FileVersion): boolean {
  if (a.presence !== b.presence) return false
  if (a.presence === 'missing') return true
  if (!isCaptured(a)) return a.type === b.type
  return a.sha256 === b.sha256 && a.bytes === b.bytes && (a.type ?? 'file') === (b.type ?? 'file')
}

/** A file that exists with bytes or is empty but exists. */
export function existsVersion(version: FileVersion): boolean {
  return isCaptured(version)
}

/**
 * Decide what restoring one selected path means.
 *
 * Turn checkpoints restore the pre-turn state but only when the path is still exactly as the turn
 * left it. Manual snapshots restore the saved bytes whatever the file looks like now, because the
 * user explicitly asked to go back to that save. Paths that could not be captured, cannot be read
 * now, or changed after the turn are blocked with a reason; nothing is ever guessed.
 */
export function classifyRestoreEntry(input: {
  file: CheckpointFileRecord
  current: FileVersion
  baseline: 'worktree' | 'manual'
  confirmedDeletes: ReadonlySet<string>
}): RestoreEntry {
  const { file, current, baseline, confirmedDeletes } = input
  if (file.skipped) return { path: file.path, action: 'blocked', reason: file.skipped }
  // "Missing when the turn started" is a known state (the file was added during the turn); anything
  // else that is not a captured version is unknown and must not be written back.
  if (!isCaptured(file.before) && file.before.presence !== 'missing') {
    return { path: file.path, action: 'blocked', reason: '没有可信的回合开始版本，不能写回' }
  }
  if (current.presence === 'read-failed') return { path: file.path, action: 'blocked', reason: '当前文件读取失败' }
  if (current.presence === 'unsupported') {
    return { path: file.path, action: 'blocked', reason: current.type === 'directory' ? '目标现在是目录，不能当成文件写回' : '目标是符号链接、目录联接或不支持的类型' }
  }
  if (current.presence === 'uncaptured') return { path: file.path, action: 'blocked', reason: '当前状态未知，没有写入' }

  if (baseline === 'manual') {
    if (existsVersion(file.before) && sameVersion(current, file.before)) return { path: file.path, action: 'none' }
    return { path: file.path, action: 'restore' }
  }

  // Turn checkpoint: the after state must be trusted to know whether the path was touched since.
  if (!isCaptured(file.after) && file.after.presence !== 'missing') {
    return { path: file.path, action: 'blocked', reason: '回合结束状态没有可信采集，不能写回' }
  }
  if (existsVersion(file.before)) {
    if (file.after.presence === 'missing') {
      if (current.presence === 'missing') return { path: file.path, action: 'restore' }
      return { path: file.path, action: 'blocked', reason: '回合结束后文件已不在，现在又出现了内容，不能覆盖' }
    }
    if (sameVersion(current, file.after)) return { path: file.path, action: existsVersion(file.before) && sameVersion(file.before, file.after) ? 'none' : 'restore' }
    if (sameVersion(current, file.before)) return { path: file.path, action: 'none' }
    return { path: file.path, action: 'blocked', reason: '当前版本与回合结束版本不一致，可能有人在回合之后改过' }
  }
  // The path did not exist when the turn started: it was added during the turn.
  if (current.presence === 'missing') return { path: file.path, action: 'none' }
  if (!isCaptured(file.after) || !sameVersion(current, file.after)) {
    return { path: file.path, action: 'blocked', reason: '当前内容已经不是回合结束时的版本' }
  }
  if (!confirmedDeletes.has(file.path)) return { path: file.path, action: 'blocked', reason: '这是回合里新增的文件，删除需要单独确认' }
  return { path: file.path, action: 'delete' }
}

/** Convert a round-3 record (added / deleted / beforeSha256 …) into the round-4 shape. Unknown facts stay "uncaptured". */
export function upgradeLegacyRecord(raw: Record<string, unknown>): CheckpointFileRecord {
  const path = String(raw.path ?? '')
  const from = (presence: unknown, sha: unknown, bytes: unknown): FileVersion => {
    if (presence === 'bytes' || presence === 'empty') {
      return { presence, bytes: Number(bytes) || 0, sha256: typeof sha === 'string' ? sha : null, type: 'file' }
    }
    if (presence === 'missing' || raw.deleted === true) return MISSING_VERSION
    if (presence === 'read-failed') return failedVersion('read-failed', 'file', Number(bytes) || 0)
    return failedVersion('uncaptured', 'file', Number(bytes) || 0)
  }
  const skipped = typeof raw.skipped === 'string' && raw.skipped ? raw.skipped : undefined
  const before = from(raw.presence, raw.beforeSha256, raw.beforeBytes)
  const after = raw.afterSha256 || raw.afterBytes
    ? { presence: (raw.afterSha256 ? 'bytes' : 'uncaptured') as FilePresence, bytes: Number(raw.afterBytes) || 0, sha256: typeof raw.afterSha256 === 'string' ? raw.afterSha256 : null, type: 'file' as FileEntryType }
    : raw.deleted === true
      ? MISSING_VERSION
      : failedVersion('uncaptured', 'file')
  return {
    path,
    kind: raw.added === true ? 'add' : raw.deleted === true ? 'delete' : 'modify',
    origin: raw.added === true ? 'untracked' : 'unstaged',
    before: skipped && !isCaptured(before) ? failedVersion('uncaptured', 'file', before.bytes) : before,
    after,
    ...(skipped ? { skipped } : {}),
  }
}

/** Split a selected set into planned actions and blocks. */
export function planRestoreEntries(input: {
  files: readonly CheckpointFileRecord[]
  selected: readonly string[]
  currentByPath: ReadonlyMap<string, FileVersion>
  baseline: 'worktree' | 'manual'
  confirmedDeletes: ReadonlySet<string>
  /** Extra per-path blocks computed by the caller (unsaved edits, busy directory…). */
  extraBlocks?: ReadonlyMap<string, string>
}): { entries: RestoreEntry[]; counts: Record<'restore' | 'delete' | 'none' | 'blocked', number> } {
  const selected = new Set(input.selected)
  const byPath = new Map(input.files.map((file) => [file.path, file]))
  const entries: RestoreEntry[] = []
  const counts = { restore: 0, delete: 0, none: 0, blocked: 0 }
  for (const path of input.selected) {
    const extra = input.extraBlocks?.get(path)
    if (extra) {
      entries.push({ path, action: 'blocked', reason: extra })
      counts.blocked += 1
      continue
    }
    const file = byPath.get(path)
    const current = input.currentByPath.get(path) ?? failedVersion('uncaptured')
    if (!file) {
      if (input.baseline === 'manual' && (current.presence === 'bytes' || current.presence === 'empty')) {
        // A manual snapshot lists every path that existed when it was taken: a path that is missing
        // from it was created afterwards, so going back to the snapshot means removing it.
        entries.push(input.confirmedDeletes.has(path) ? { path, action: 'delete' } : { path, action: 'blocked', reason: '保存快照之后新建的文件，删除需要单独确认' })
      } else {
        entries.push({ path, action: 'blocked', reason: '这个路径不在检查点清单里，没有它的保存状态' })
      }
      counts[entries[entries.length - 1]!.action] += 1
      continue
    }
    const entry = classifyRestoreEntry({ file, current, baseline: input.baseline, confirmedDeletes: input.confirmedDeletes })
    if (!selected.has(path)) continue
    counts[entry.action] += 1
    entries.push(entry)
  }
  return { entries, counts }
}
