/** In-memory file edit identity and save-result helpers. Revisions themselves are SHA-256 hashes from the main process. */

export type WorkspaceWriteCode =
  | 'revision-required'
  | 'conflict'
  | 'missing'
  | 'not-editable'
  | 'too-large'
  | 'out-of-bounds'
  | 'write-failed'

export interface WorkspaceFileWriteSuccess {
  ok: true
  path: string
  sizeBytes: number
  revision: string
}

export interface WorkspaceFileWriteFailure {
  ok: false
  code: WorkspaceWriteCode
  message: string
  path?: string
  revision?: string | null
  diskContent?: string | null
  binary?: boolean
  truncated?: boolean
}

export type WorkspaceFileWriteResult = WorkspaceFileWriteSuccess | WorkspaceFileWriteFailure

export interface FileEditBuffer {
  cwd: string
  path: string
  baseline: string
  revision: string
  draft: string
  binary: boolean
  truncated: boolean
}

export function fileEditKey(cwd: string, relPath: string): string {
  const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const rel = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  return `${root}::${rel}`
}

export function isFileDirty(buffer: Pick<FileEditBuffer, 'baseline' | 'draft' | 'binary' | 'truncated'> | null | undefined): boolean {
  if (!buffer || buffer.binary || buffer.truncated) return false
  return buffer.draft !== buffer.baseline
}

export type OpenFileAction = 'focus' | 'confirm-switch' | 'load'

/** Re-clicking the open file must not reload it. A dirty switch needs an explicit choice. */
export function decideOpenFile(currentPath: string | null, nextPath: string, dirty: boolean): OpenFileAction {
  if (currentPath !== null && currentPath === nextPath) return 'focus'
  if (dirty) return 'confirm-switch'
  return 'load'
}

export function isCurrentRequest(requestId: number, latestId: number): boolean {
  return requestId === latestId
}

/**
 * A successful save promotes only the bytes that were submitted.
 * Keystrokes that landed after the snapshot stay in the draft.
 */
export function bufferAfterSuccessfulSave(
  buffer: FileEditBuffer,
  submitted: string,
  revision: string,
): FileEditBuffer {
  return {
    ...buffer,
    baseline: submitted,
    revision,
  }
}

export function applySaveToDraft(currentDraft: string, submitted: string): { baseline: string; draft: string; dirty: boolean } {
  return {
    baseline: submitted,
    draft: currentDraft,
    dirty: currentDraft !== submitted,
  }
}

export interface UnsavedBody {
  cwd: string
  path: string
  draft: string
  revision: string
}

type SavedListener = (body: UnsavedBody, result: WorkspaceFileWriteSuccess) => void
export class UnsavedBodyStore {
  private readonly listeners = new Set<SavedListener>()
  private readonly bodies = new Map<string, UnsavedBody>()

  onSaved(listener: SavedListener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  replace(next: readonly UnsavedBody[]) {
    this.bodies.clear()
    for (const body of next) this.bodies.set(fileEditKey(body.cwd, body.path), body)
  }

  async save(write: (cwd: string, path: string, draft: string, revision: string) => Promise<WorkspaceFileWriteResult>): Promise<{ ok: boolean; failed: string[] }> {
    const { bodies, listeners } = this
    const failed: string[] = []
    for (const [key, body] of [...bodies]) {
      const pending = bodies.get(key)
      if (!pending || pending.draft !== body.draft || pending.revision !== body.revision) continue
      try {
        const result = await write(body.cwd, body.path, body.draft, body.revision)
        if (!result.ok) {
          failed.push(`${body.path}：${result.message}`)
          continue
        }
        const latest = bodies.get(key)
        if (latest?.revision === body.revision) {
          if (latest.draft === body.draft) bodies.delete(key)
          else bodies.set(key, { ...latest, revision: result.revision })
        }
        for (const listener of listeners) listener(body, result)
      } catch (error) {
        failed.push(`${body.path}：${String(error)}`)
      }
    }
    if (bodies.size && !failed.length) failed.push('保存期间仍有修改，请核对后再退出')
    return { ok: failed.length === 0, failed }
  }
}
