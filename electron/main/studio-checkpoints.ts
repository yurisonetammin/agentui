/**
 * Round checkpoints and manual snapshots (round 4, B3 + W).
 *
 * A checkpoint lists every tracked and untracked (non-ignored) path of the working tree with its
 * real state before and after the turn. Bytes are kept as content-addressed objects under the
 * application state directory, never inside the repository. Restoring always goes through
 * preview → confirmation bound to the preview → whole-group pre-flight → journaled write, and a
 * finished restore can be undone; an interrupted write can be recovered after a restart.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ChangeKind, ChangeOrigin, CheckpointFileRecord, FileVersion } from '@shared/checkpoint-plan'
import { MISSING_VERSION, failedVersion, isCaptured, planRestoreEntries, sameVersion, upgradeLegacyRecord } from '@shared/checkpoint-plan'
import {
  RESTORE_PREVIEW_MAX_CHARS,
  RESTORE_PREVIEW_MAX_LINES,
  type CheckpointDetailView,
  type CheckpointListView,
  type PendingOpView,
  type RestoreEntryView,
  type RestoreOutcome,
  type RestorePreview,
  type RestoreTextPreview,
  type RetentionPolicyView,
  type WriteStepOutcome,
} from '@shared/studio-contract'
import { studioFailure } from '@shared/studio-contract'
import type { GitService } from './git/git-service'
import type { GitFileChange } from '@shared/types'
import {
  MAX_CHECKPOINT_BYTES,
  MAX_OBJECT_BYTES,
  PathGuard,
  applyWriteTransaction,
  buildUndoSteps,
  objectKey,
  readVersion,
  recoverTransaction,
  sha256,
  looksBinary,
  unsupportedReason,
  versionOfBytes,
  withRootLock,
  type BlockedEntry,
  type OpFaultHooks,
  type OpJournal,
  type TransactionResult,
  type WriteStep,
} from './studio-writes'

export interface CheckpointManifest {
  formatVersion: number
  id: string
  projectId: string
  cwd: string
  repoRoot: string | null
  threadId: string | null
  turnId: string | null
  head: string | null
  branch: string | null
  createdAt: number
  endedAt: number | null
  /** When the before-bytes were complete on disk; the prompt is released only after this. */
  baselineReadyAt: number | null
  /** When the main process released the prompt of this turn (null when it never did). */
  promptSentAt: number | null
  /** True when the app was restarted while the turn was open; the after-state is the restart-time state. */
  interrupted: boolean
  baseline: 'worktree' | 'manual'
  state: 'open' | 'closed'
  files: CheckpointFileRecord[]
  stats: { total: number; captured: number; skipped: number; bytes: number }
  review: 'unreviewed' | 'reviewing' | 'reviewed'
  verification: 'not-run' | 'passed' | 'failed' | 'pending'
  verificationRunIds: string[]
  notRecoverableReason: string | null
}

export interface CheckpointManagerOptions {
  faults?: OpFaultHooks
  /** Reason a directory cannot be written right now (a session is running in it), or null. */
  directoryBusy?: (cwd: string) => string | null
  hasUnsaved?: (cwd: string, path?: string) => boolean
  /** Current retention choice of the project. */
  retentionFor?: (projectId: string) => boolean
  /** Test-only: makes the baseline capture slow, so a test can prove the prompt waits for it. */
  captureDelayMs?: number
}

const KEEP_TURNS = 30

interface Capture {
  versions: Map<string, FileVersion>
  reasons: Map<string, string>
  captured: number
  bytes: number
}

function atomicJson(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value))
  renameSync(tmp, file)
}

export class CheckpointManager {
  readonly root: string

  constructor(
    private readonly stateDir: string,
    private readonly git: Pick<GitService, 'getStatus' | 'revParse' | 'listTracked' | 'listUntracked' | 'indexEntries'>,
    private readonly options: CheckpointManagerOptions = {},
  ) {
    this.root = join(stateDir, 'checkpoints')
  }

  private folder(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw studioFailure('invalid-input', '检查点编号无效', id)
    return join(this.root, id)
  }

  private loadManifest(id: string): { manifest: CheckpointManifest; files: CheckpointFileRecord[]; legacy: boolean } {
    const file = join(this.folder(id), 'manifest.json')
    if (!existsSync(file)) throw studioFailure('not-found', '这份检查点不存在或已被清理', id)
    let raw: Partial<CheckpointManifest> & { files?: CheckpointFileRecord[] }
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      throw studioFailure('io', '检查点清单损坏，只能查看，不能写回', id)
    }
    if (!raw || typeof raw.projectId !== 'string' || typeof raw.cwd !== 'string' || !Array.isArray(raw.files)) {
      throw studioFailure('io', '检查点清单缺少必要字段，只能查看，不能写回', id)
    }
    const legacy = raw.formatVersion !== 2
    const files = legacy ? raw.files.map((item) => upgradeLegacyRecord(item as unknown as Record<string, unknown>)) : raw.files
    const manifest: CheckpointManifest = {
      formatVersion: raw.formatVersion ?? 1,
      id,
      projectId: raw.projectId,
      cwd: raw.cwd,
      repoRoot: raw.repoRoot ?? raw.cwd,
      threadId: raw.threadId ?? null,
      turnId: raw.turnId ?? null,
      head: raw.head ?? null,
      branch: raw.branch ?? null,
      createdAt: raw.createdAt ?? 0,
      endedAt: raw.endedAt ?? null,
      baselineReadyAt: raw.baselineReadyAt ?? raw.createdAt ?? null,
      promptSentAt: raw.promptSentAt ?? null,
      interrupted: raw.interrupted === true,
      baseline: raw.baseline === 'manual' ? 'manual' : 'worktree',
      state: raw.state === 'open' ? 'open' : 'closed',
      files: [],
      stats: raw.stats ?? { total: files.length, captured: 0, skipped: 0, bytes: 0 },
      review: raw.review ?? 'unreviewed',
      verification: raw.verification ?? 'not-run',
      verificationRunIds: raw.verificationRunIds ?? [],
      notRecoverableReason: raw.notRecoverableReason ?? null,
    }
    return { manifest, files, legacy }
  }

  private saveManifest(manifest: CheckpointManifest, files: CheckpointFileRecord[]): void {
    atomicJson(join(this.folder(manifest.id), 'manifest.json'), { ...manifest, files })
  }

  policy(projectId: string): RetentionPolicyView {
    const keepSource = this.options.retentionFor?.(projectId) ?? false
    let checkpoints = 0
    let bytesOnDisk = 0
    for (const view of this.list(projectId)) {
      checkpoints += 1
      bytesOnDisk += this.folderBytes(join(this.root, view.id))
    }
    return {
      keepSource,
      root: this.root,
      location: '应用状态目录下的 checkpoints 文件夹（不写入仓库，不写入会话日志）',
      maxBytesPerFile: MAX_OBJECT_BYTES,
      maxBytesPerCheckpoint: MAX_CHECKPOINT_BYTES,
      keepTurns: KEEP_TURNS,
      checkpoints,
      bytesOnDisk,
    }
  }

  private folderBytes(dir: string): number {
    let total = 0
    const walk = (current: string) => {
      let entries
      try {
        entries = readdirSync(current, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const abs = join(current, entry.name)
        if (entry.isDirectory()) walk(abs)
        else {
          try {
            total += statSync(abs).size
          } catch {
            /* ignore */
          }
        }
      }
    }
    walk(dir)
    return total
  }

  /** Read every path of the working tree plus what Git says about it (rename ends, staged state). */
  private async survey(cwd: string) {
    const status = await this.git.getStatus(cwd)
    if (!status.isRepo || !status.repoRoot) throw studioFailure('unsupported', '不是 Git 工作区，只能查看说明，不能保存源码检查点。', cwd)
    const [head, tracked, untracked] = await Promise.all([
      this.git.revParse(status.repoRoot, 'HEAD'),
      this.git.listTracked(status.repoRoot),
      this.git.listUntracked(status.repoRoot),
    ])
    const changes = new Map<string, GitFileChange>()
    const renames = new Map<string, string>()
    for (const change of status.changes) {
      if (change.oldPath) renames.set(change.path, change.oldPath)
      if (!changes.has(change.path)) changes.set(change.path, change)
    }
    const paths = [...new Set([...tracked, ...untracked])]
    return { repoRoot: status.repoRoot, branch: status.branch, head, tracked, untracked, changes, renames, paths }
  }

  private originOf(path: string, untracked: readonly string[], changes: Map<string, GitFileChange>): ChangeOrigin {
    const change = changes.get(path)
    if (!change) return 'clean'
    if (change.untracked) return 'untracked'
    return change.staged ? 'staged' : 'unstaged'
  }

  /** Copy the bytes of every capturable path into `folder` and record the state of all of them. */
  private capture(repoRoot: string, folder: string, paths: readonly string[]): Capture {
    const guard = new PathGuard(repoRoot)
    const capture: Capture = { versions: new Map(), reasons: new Map(), captured: 0, bytes: 0 }
    mkdirSync(folder, { recursive: true })
    for (const rel of paths) {
      const target = guard.check(rel)
      if (!target.ok) {
        capture.versions.set(rel, failedVersion('uncaptured'))
        capture.reasons.set(rel, `未采集：${target.reason}`)
        continue
      }
      let st
      try {
        st = lstatSync(target.abs)
      } catch (error) {
        capture.versions.set(rel, (error as NodeJS.ErrnoException).code === 'ENOENT' ? MISSING_VERSION : failedVersion('read-failed'))
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') capture.reasons.set(rel, '读取失败，未采集')
        continue
      }
      if (st.isSymbolicLink()) {
        capture.versions.set(rel, failedVersion('unsupported', 'symlink'))
        capture.reasons.set(rel, '符号链接或目录联接，未纳入')
        continue
      }
      if (st.isDirectory()) {
        capture.versions.set(rel, failedVersion('unsupported', 'directory'))
        capture.reasons.set(rel, '路径是目录，未纳入')
        continue
      }
      if (!st.isFile() || st.size > MAX_OBJECT_BYTES || unsupportedReason(rel, null)) {
        capture.versions.set(rel, failedVersion('unsupported', 'file', st.size))
        capture.reasons.set(rel, unsupportedReason(rel, null) ?? (st.isFile() ? '超过 1MB，未纳入' : '非常规文件，未纳入'))
        continue
      }
      let bytes: Buffer
      try {
        bytes = readFileSync(target.abs)
      } catch {
        capture.versions.set(rel, failedVersion('read-failed', 'file', st.size))
        capture.reasons.set(rel, '读取失败，未采集')
        continue
      }
      const version = versionOfBytes(bytes)
      capture.versions.set(rel, version)
      const reason = unsupportedReason(rel, bytes)
      if (reason) {
        capture.reasons.set(rel, reason)
        continue
      }
      if (capture.bytes + bytes.length > MAX_CHECKPOINT_BYTES) {
        capture.reasons.set(rel, `超出单份检查点 ${MAX_CHECKPOINT_BYTES / 1024 / 1024}MB 的容量上限，未纳入`)
        continue
      }
      writeFileSync(join(folder, objectKey(rel)), bytes)
      capture.captured += 1
      capture.bytes += bytes.length
    }
    return capture
  }

  private buildRecords(input: {
    paths: readonly string[]
    before: Capture
    after: Capture | null
    untracked: readonly string[]
    changes: Map<string, GitFileChange>
    renames: Map<string, string>
    newPaths: ReadonlySet<string>
  }): CheckpointFileRecord[] {
    const records: CheckpointFileRecord[] = []
    for (const path of input.paths) {
      const before = input.before.versions.get(path) ?? (input.newPaths.has(path) ? MISSING_VERSION : failedVersion('uncaptured'))
      const after = input.after ? input.after.versions.get(path) ?? MISSING_VERSION : failedVersion('uncaptured')
      const reason = input.before.reasons.get(path) ?? input.after?.reasons.get(path)
      // Where the difference came from at the time of the checkpoint.
      const origin = this.originOf(path, input.untracked, input.changes)
      let kind: ChangeKind
      if (input.after) {
        if (!isCaptured(before) && before.presence !== 'missing') kind = 'modify'
        else if (before.presence === 'missing') kind = isCaptured(after) ? 'add' : 'unchanged'
        else if (after.presence === 'missing') kind = 'delete'
        else if (!isCaptured(after)) kind = 'modify'
        else kind = sameVersion(before, after) ? 'unchanged' : 'modify'
      } else {
        kind = origin === 'clean' ? 'unchanged' : origin === 'untracked' ? 'add' : 'modify'
      }
      const oldPath = input.renames.get(path) ?? null
      records.push({
        path,
        ...(oldPath ? { oldPath } : {}),
        kind: oldPath && kind !== 'unchanged' ? 'rename' : kind,
        origin,
        before,
        after,
        ...(reason ? { skipped: reason } : {}),
      })
    }
    return records
  }

  /** Manual snapshot: the current bytes of every path, clean or not, so later changes can be undone to this save. */
  async captureManual(input: { projectId: string; cwd: string; threadId?: string | null }): Promise<{ ok: true; id: string; stats: CheckpointManifest['stats'] } | { ok: false; reason: string }> {
    if (this.options.retentionFor?.(input.projectId) !== true) {
      return { ok: false, reason: '这个项目没有开启源码留存，不会复制任何源码。先在检查点面板勾选「保留源码副本」。' }
    }
    const workspace = await this.survey(resolve(input.cwd))
    const id = randomUUID()
    const folder = this.folder(id)
    mkdirSync(join(folder, 'before'), { recursive: true })
    const before = this.capture(workspace.repoRoot, join(folder, 'before'), workspace.paths)
    const records = this.buildRecords({ paths: workspace.paths, before, after: null, untracked: workspace.untracked, changes: workspace.changes, renames: workspace.renames, newPaths: new Set() })
    // A manual snapshot is its own target state: before and after are the same save.
    for (const record of records) record.after = record.before
    const manifest: CheckpointManifest = {
      formatVersion: 2,
      id,
      projectId: input.projectId,
      cwd: workspace.repoRoot,
      repoRoot: workspace.repoRoot,
      threadId: input.threadId ?? null,
      turnId: null,
      head: workspace.head,
      branch: workspace.branch,
      createdAt: Date.now(),
      endedAt: null,
      baselineReadyAt: null,
      promptSentAt: null,
      interrupted: false,
      baseline: 'manual',
      state: 'closed',
      files: [],
      stats: { total: records.length, captured: before.captured, skipped: before.reasons.size, bytes: before.bytes },
      review: 'reviewed',
      verification: 'not-run',
      verificationRunIds: [],
      notRecoverableReason: null,
    }
    this.saveManifest(manifest, records)
    return { ok: true, id, stats: manifest.stats }
  }

  /** Baseline taken before the first writable request of a turn. Returns only after the bytes are on disk. */
  async beginTurn(input: { projectId: string; cwd: string; threadId?: string | null; turnId?: string | null }): Promise<{ ok: true; id: string; stats: CheckpointManifest['stats'] } | { ok: false; reason: string; retention: boolean }> {
    if (!this.options.retentionFor || this.options.retentionFor(input.projectId) !== true) {
      return { ok: false, reason: '项目没有开启源码留存，这一轮不可恢复', retention: false }
    }
    try {
      const workspace = await this.survey(resolve(input.cwd))
      const id = randomUUID()
      const folder = this.folder(id)
      mkdirSync(join(folder, 'before'), { recursive: true })
      if (this.options.captureDelayMs) await new Promise((done) => setTimeout(done, this.options.captureDelayMs))
      const before = this.capture(workspace.repoRoot, join(folder, 'before'), workspace.paths)
      const records = this.buildRecords({ paths: workspace.paths, before, after: null, untracked: workspace.untracked, changes: workspace.changes, renames: workspace.renames, newPaths: new Set() })
      const manifest: CheckpointManifest = {
        formatVersion: 2,
        id,
        projectId: input.projectId,
        cwd: workspace.repoRoot,
        repoRoot: workspace.repoRoot,
        threadId: input.threadId ?? null,
        turnId: input.turnId ?? null,
        head: workspace.head,
        branch: workspace.branch,
        createdAt: Date.now(),
        endedAt: null,
        baselineReadyAt: null,
        promptSentAt: null,
        interrupted: false,
        baseline: 'worktree',
        state: 'open',
        files: [],
        stats: { total: records.length, captured: before.captured, skipped: before.reasons.size, bytes: before.bytes },
        review: 'unreviewed',
        verification: 'not-run',
        verificationRunIds: [],
        notRecoverableReason: before.versions.size === 0 ? '没有采集到任何文件，这一轮不可恢复' : null,
      }
      // Every before-byte is written above; only now is the baseline ready.
      manifest.baselineReadyAt = Date.now()
      this.saveManifest(manifest, records)
      if (input.turnId) {
        this.open.set(input.turnId, id)
        this.turnIndex.set(input.turnId, id)
        if (this.turnIndex.size > 200) this.turnIndex.delete(this.turnIndex.keys().next().value as string)
      }
      return { ok: true, id, stats: manifest.stats }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error), retention: true }
    }
  }

  private readonly open = new Map<string, string>()
  /** Turn id → checkpoint id, kept after the turn so late verification results still find the record. */
  private readonly turnIndex = new Map<string, string>()

  /** The view the history panel uses; the records are the same ones a restore is planned from. */
  detailView(id: string, projectId: string): CheckpointDetailView {
    const { manifest, files, pendingOps } = this.detail(id, projectId)
    return {
      id: manifest.id,
      projectId: manifest.projectId,
      cwd: manifest.cwd,
      threadId: manifest.threadId,
      turnId: manifest.turnId,
      head: manifest.head,
      branch: manifest.branch,
      createdAt: manifest.createdAt,
      endedAt: manifest.endedAt,
      baselineReadyAt: manifest.baselineReadyAt,
      promptSentAt: manifest.promptSentAt,
      interrupted: manifest.interrupted,
      baseline: manifest.formatVersion === 2 ? manifest.baseline : 'legacy',
      review: manifest.review,
      verification: manifest.verification,
      verificationRunIds: manifest.verificationRunIds,
      notRecoverableReason: manifest.notRecoverableReason,
      files,
      pendingOps,
    }
  }

  /** Recorded by the main process at the moment it releases the prompt, so the ordering can be audited. */
  markPromptSent(turnId: string, at: number): void {
    const id = this.open.get(turnId)
    if (!id) return
    try {
      const { manifest, files } = this.loadManifest(id)
      if (manifest.promptSentAt !== null) return
      manifest.promptSentAt = at
      this.saveManifest(manifest, files)
    } catch {
      /* the checkpoint is gone; nothing to record */
    }
  }

  /** A turn that was still open when the app was restarted: close it with the state found now. */
  async closeInterrupted(): Promise<string[]> {
    const closed: string[] = []
    if (!existsSync(this.root)) return closed
    for (const name of readdirSync(this.root)) {
      try {
        const { manifest } = this.loadManifest(name)
        if (manifest.state !== 'open' || !/^[0-9a-f-]{36}$/.test(name)) continue
        const view = await this.finish(name, { interrupted: true })
        if (view) closed.push(name)
      } catch {
        /* unreadable folders are reported as read-only by list() */
      }
    }
    return closed
  }

  async finishOpenTurn(turnId: string): Promise<CheckpointListView | null> {
    const id = this.open.get(turnId)
    if (!id) return null
    this.open.delete(turnId)
    return this.finish(id)
  }

  forgetOpenTurn(turnId: string): void {
    const id = this.open.get(turnId)
    this.open.delete(turnId)
    // The turn was abandoned before it started: close it so the history never shows a running turn.
    if (id) void this.finish(id).catch(() => undefined)
  }

  /** Collect the real final state of the union of start paths and paths that exist now. */
  async finish(id: string, options: { interrupted?: boolean } = {}): Promise<CheckpointListView | null> {
    let loaded: ReturnType<CheckpointManager['loadManifest']>
    try {
      loaded = this.loadManifest(id)
    } catch {
      return null
    }
    const { manifest, files } = loaded
    if (manifest.state === 'closed') return this.toView(manifest, files)
    try {
      if (options.interrupted) manifest.interrupted = true
      const workspace = await this.survey(manifest.cwd)
      const paths = [...new Set([...files.map((file) => file.path), ...workspace.paths])]
      const before: Capture = { versions: new Map(files.map((file) => [file.path, file.before])), reasons: new Map(files.filter((f) => f.skipped).map((f) => [f.path, f.skipped!])), captured: manifest.stats.captured, bytes: manifest.stats.bytes }
      // Paths that appeared since the start were not captured; their "before" is a known "missing".
      const versions = new Map<string, FileVersion>()
      const reasons = new Map<string, string>()
      const guard = new PathGuard(workspace.repoRoot)
      for (const path of paths) {
        const target = guard.check(path)
        if (!target.ok) {
          versions.set(path, failedVersion('uncaptured'))
          reasons.set(path, `未采集：${target.reason}`)
          continue
        }
        const version = readVersion(target.abs)
        versions.set(path, version)
        if (version.presence === 'read-failed') reasons.set(path, '结束时读取失败')
      }
      const afterCapture: Capture = { versions, reasons, captured: 0, bytes: 0 }
      const startPaths = new Set(files.map((file) => file.path))
      const records = this.buildRecords({ paths, before, after: afterCapture, untracked: workspace.untracked, changes: workspace.changes, renames: workspace.renames, newPaths: new Set(paths.filter((path) => !startPaths.has(path))) })
      manifest.files = []
      manifest.state = 'closed'
      manifest.endedAt = Date.now()
      manifest.head = workspace.head
      manifest.branch = workspace.branch
      // Only retain changed, safe text under the same opt-in and shared byte budget.
      // These objects are for historical review only. Restore never consumes them.
      let retained = manifest.stats.bytes
      if (!manifest.interrupted && this.options.retentionFor?.(manifest.projectId) === true) {
        const folder = join(this.folder(manifest.id), 'after')
        for (const file of records) {
          if (file.skipped || file.kind === 'unchanged' || !isCaptured(file.after)) continue
          const target = guard.check(file.path)
          if (!target.ok) continue
          try {
            const stat = lstatSync(target.abs)
            if (!stat.isFile() || stat.size > MAX_OBJECT_BYTES || retained + stat.size > MAX_CHECKPOINT_BYTES) continue
            const data = readFileSync(target.abs)
            if (!sameVersion(versionOfBytes(data), file.after) || unsupportedReason(file.path, data)) continue
            mkdirSync(folder, { recursive: true })
            if (lstatSync(folder).isSymbolicLink()) continue
            writeFileSync(join(folder, objectKey(file.path)), data, { flag: 'wx' })
            retained += data.length
          } catch {
            // A missing review copy must never make the baseline unrestorable.
          }
        }
      }
      manifest.stats = { ...manifest.stats, total: records.length, bytes: retained }
      this.saveManifest(manifest, records)
      return this.toView(manifest, records)
    } catch (error) {
      manifest.notRecoverableReason = `结束时采集失败：${error instanceof Error ? error.message : String(error)}`
      this.saveManifest(manifest, files)
      return this.toView(manifest, files)
    }
  }

  private toView(manifest: CheckpointManifest, files: CheckpointFileRecord[]): CheckpointListView {
    const trusted = files.length > 0 && files.every((file) => isCaptured(file.before) || file.before.presence === 'missing' || file.skipped !== undefined)
    // A file whose state could not be read at all is not a policy skip: the record is flagged, and that entry is blocked.
    const failedCapture = files.some((file) => file.before.presence === 'read-failed' || file.before.presence === 'uncaptured' || file.before.presence === 'unsupported')
    const failedReason = failedCapture ? `有 ${files.filter((file) => file.before.presence === 'read-failed' || file.before.presence === 'uncaptured' || file.before.presence === 'unsupported').length} 个文件在保存时读取失败，这些路径不能写回，其余路径可以单独选择恢复` : null
    return {
      id: manifest.id,
      baseline: manifest.formatVersion === 2 ? manifest.baseline : 'legacy',
      state: manifest.state,
      createdAt: manifest.createdAt,
      endedAt: manifest.endedAt,
      baselineReadyAt: manifest.baselineReadyAt,
      promptSentAt: manifest.promptSentAt,
      interrupted: manifest.interrupted,
      threadId: manifest.threadId,
      turnId: manifest.turnId,
      cwd: manifest.cwd,
      fileCount: files.length,
      skippedCount: files.filter((file) => file.skipped).length,
      restorable: manifest.formatVersion === 2 && manifest.state === 'closed' && trusted && !manifest.notRecoverableReason && !failedCapture,
      reason: manifest.formatVersion !== 2
        ? '旧版记录没有完整的回合基线，只能查看，不能写回'
        : manifest.state === 'open'
          ? '这一轮还没有结束'
          : manifest.notRecoverableReason ?? failedReason,
      pendingOps: this.pendingOpIds(manifest.id).length,
    }
  }

  list(projectId: string): CheckpointListView[] {
    if (!existsSync(this.root)) return []
    const views: CheckpointListView[] = []
    for (const name of readdirSync(this.root)) {
      try {
        const { manifest, files } = this.loadManifest(name)
        if (manifest.projectId !== projectId) continue
        views.push(this.toView(manifest, files))
      } catch {
        /* a folder without a readable manifest is not listed; it is never deleted automatically */
      }
    }
    return views.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Keep only the newest `keep` turn checkpoints of the project; manual snapshots are never pruned here. */
  prune(projectId: string, keep = KEEP_TURNS): { removed: number; kept: number } {
    const turns = this.list(projectId).filter((item) => item.baseline === 'worktree' && item.state === 'closed' && item.pendingOps === 0)
    const extra = turns.slice(Math.max(0, keep))
    for (const item of extra) rmSync(join(this.root, item.id), { recursive: true, force: true })
    return { removed: extra.length, kept: turns.length - extra.length }
  }

  /** Explicit cleanup chosen by the user; turning retention off never calls this. */
  clear(projectId: string, scope: 'turn' | 'manual' | 'all'): { removed: number } {
    const targets = this.list(projectId).filter((item) => item.pendingOps === 0 && (scope === 'all' || (scope === 'turn' ? item.baseline !== 'manual' : item.baseline === 'manual')))
    for (const item of targets) rmSync(join(this.root, item.id), { recursive: true, force: true })
    return { removed: targets.length }
  }

  // ── restore ──────────────────────────────────────────────────────────────

  private ownedManifest(projectId: string, id: string) {
    const loaded = this.loadManifest(id)
    if (loaded.manifest.projectId !== projectId) throw studioFailure('forbidden', '这份检查点不属于当前项目，只能查看', id)
    return loaded
  }

  async preview(input: { projectId: string; id: string; selected: readonly string[]; confirmDeletes?: readonly string[]; unsavedPaths?: readonly string[] }): Promise<RestorePreview> {
    const { manifest, files, legacy } = this.ownedManifest(input.projectId, input.id)
    const selected = [...new Set(input.selected.filter((path) => typeof path === 'string' && path.length > 0))]
    const guard = new PathGuard(manifest.cwd)
    const unsaved = new Set(input.unsavedPaths ?? [])
    const extraBlocks = new Map<string, string>()
    const busy = this.options.directoryBusy?.(manifest.cwd) ?? null
    const readOnlyReason = busy ?? (legacy ? '旧版记录没有完整的回合基线，只能查看，不能写回' : null) ?? manifest.notRecoverableReason
    if (readOnlyReason) extraBlocks.set('*', readOnlyReason)
    const currentByPath = new Map<string, FileVersion>()
    for (const file of files) {
      const target = guard.check(file.path)
      currentByPath.set(file.path, target.ok ? readVersion(target.abs) : failedVersion('uncaptured'))
    }
    for (const path of selected) {
      const target = guard.check(path)
      if (!target.ok) extraBlocks.set(path, target.reason)
      if (unsaved.has(path) || this.options.hasUnsaved?.(manifest.cwd, path)) extraBlocks.set(path, '工作台里有这个文件的未保存编辑，先保存或放弃再恢复')
      // A selected path that the record does not list still needs its real current state.
      if (!currentByPath.has(path)) currentByPath.set(path, target.ok ? readVersion(target.abs) : failedVersion('uncaptured'))
    }
    const baseline = legacy ? 'worktree' : manifest.baseline
    const { entries, counts } = planRestoreEntries({ files, selected, currentByPath, baseline, confirmedDeletes: new Set(input.confirmDeletes ?? []), extraBlocks })
    const all = planRestoreEntries({ files, selected, currentByPath, baseline, confirmedDeletes: new Set(selected), extraBlocks })
    const deletes = all.entries.filter((entry) => entry.action === 'delete').map((entry) => entry.path)
    const views: RestoreEntryView[] = entries.map((entry) => {
      const file = files.find((item) => item.path === entry.path)
      return {
        path: entry.path,
        ...(file?.oldPath ? { oldPath: file.oldPath } : {}),
        kind: file?.kind ?? 'modify',
        action: entry.action,
        ...(entry.reason ? { reason: entry.reason } : {}),
        before: file?.before ?? failedVersion('uncaptured'),
        after: file?.after ?? failedVersion('uncaptured'),
        current: currentByPath.get(entry.path) ?? failedVersion('uncaptured'),
      }
    })
    // The Git index is part of what the user saw: staging or unstaging after the preview invalidates the confirmation.
    const index = await this.git.indexEntries(manifest.cwd).catch(() => [])
    const indexDigest = sha256(Buffer.from(index.map((entry) => [entry.mode, entry.oid, entry.stage, entry.path].join(' ')).join('\n'), 'utf8'))
    const token = sha256(Buffer.from(JSON.stringify({
      id: manifest.id,
      baseline,
      state: manifest.state,
      index: indexDigest,
      confirmDeletes: [...(input.confirmDeletes ?? [])].sort(),
      entries: views.map((entry) => [entry.path, entry.action, entry.reason ?? '', entry.current.sha256, entry.current.presence, entry.before.sha256]),
    }), 'utf8')).slice(0, 32)
    return {
      id: manifest.id,
      projectId: manifest.projectId,
      cwd: manifest.cwd,
      baseline: legacy ? 'legacy' : manifest.baseline,
      createdAt: manifest.createdAt,
      endedAt: manifest.endedAt,
      threadId: manifest.threadId,
      turnId: manifest.turnId,
      token,
      entries: views,
      counts,
      deletes,
      readOnlyReason,
    }
  }

  private emptyOutcome(reason: string, report: string[] = [reason]): RestoreOutcome {
    return { ok: false, opId: null, results: [], reason, needsRecovery: false, report, backupDir: null }
  }

  private toOutcome(result: TransactionResult, opDir: string | null): RestoreOutcome {
    if (result.ok) {
      return { ok: true, opId: result.opId, results: result.results, needsRecovery: false, report: result.report, backupDir: opDir }
    }
    return {
      ok: false,
      opId: result.opId,
      results: result.results,
      reason: result.reason,
      needsRecovery: result.needsRecovery,
      report: result.report,
      backupDir: result.needsRecovery || result.results.some((item) => item.status === 'rolled-back') ? opDir : null,
    }
  }

  async restore(input: { projectId: string; id: string; selected: readonly string[]; token: string; confirmDeletes: readonly string[]; unsavedPaths?: readonly string[] }): Promise<RestoreOutcome> {
    const { manifest, files, legacy } = this.ownedManifest(input.projectId, input.id)
    if (legacy) return this.emptyOutcome('旧版记录没有完整的基线，只能查看，不能写回')
    return withRootLock(manifest.cwd, async () => {
      const preview = await this.preview({ ...input, unsavedPaths: input.unsavedPaths ?? [] })
      if (preview.token !== input.token) {
        return this.emptyOutcome('预览之后文件、所选路径或未保存编辑发生了变化，原来的确认已失效。请重新预览并确认。', ['没有写入任何文件：预览已过期'])
      }
      if (preview.readOnlyReason) return this.emptyOutcome(preview.readOnlyReason)
      const blocked = preview.entries.filter((entry) => entry.action === 'blocked')
      if (blocked.length) {
        return this.emptyOutcome(`有 ${blocked.length} 个路径不能恢复，整组一个都没有写入`, blocked.map((entry) => `${entry.path}：${entry.reason}`))
      }
      const guard = new PathGuard(manifest.cwd)
      const steps: WriteStep[] = []
      const problems: BlockedEntry[] = []
      for (const entry of preview.entries) {
        if (entry.action !== 'restore' && entry.action !== 'delete') continue
        const target = guard.check(entry.path)
        if (!target.ok) {
          problems.push({ path: entry.path, reason: target.reason })
          continue
        }
        if (entry.action === 'delete') {
          steps.push({ path: entry.path, action: 'delete', payload: null, expect: readVersion(target.abs) })
          continue
        }
        const file = files.find((item) => item.path === entry.path)
        const object = join(this.folder(manifest.id), 'before', objectKey(entry.path))
        let bytes: Buffer | null = null
        try {
          if (existsSync(object) && statSync(object).isFile()) bytes = readFileSync(object)
        } catch {
          bytes = null
        }
        if (!bytes || !file || bytes.length !== file.before.bytes || sha256(bytes) !== file.before.sha256) {
          problems.push({ path: entry.path, reason: bytes ? '检查点对象损坏（长度或摘要不符），不能写回' : '检查点对象缺失，不能写回' })
          continue
        }
        steps.push({ path: entry.path, action: 'write', payload: bytes, expect: readVersion(target.abs) })
      }
      if (problems.length) return this.emptyOutcome('整组预检没有通过，一个文件都没有写入', problems.map((item) => `${item.path}：${item.reason}`))
      if (!steps.length) return this.emptyOutcome('所选路径已经是检查点里的状态，没有需要写回的文件')
      const opId = randomUUID()
      const opDir = join(this.folder(manifest.id), 'ops', opId)
      const result = applyWriteTransaction({ id: opId, root: manifest.cwd, opDir, kind: 'restore', steps, faults: this.options.faults, busyReason: this.options.directoryBusy?.(manifest.cwd) ??
        (steps.some(step => this.options.hasUnsaved?.(manifest.cwd, step.path)) ? '文件仍有未保存编辑，没有写入' : null), meta: { checkpointId: manifest.id, baseline: manifest.baseline } })
      if (result.ok) {
        manifest.review = 'reviewed'
        this.saveManifest(manifest, files)
      }
      return this.toOutcome(result, opDir)
    })
  }

  private opFolders(checkpointId: string): Array<{ opId: string; dir: string; journal: OpJournal }> {
    const root = join(this.folder(checkpointId), 'ops')
    if (!existsSync(root)) return []
    const out: Array<{ opId: string; dir: string; journal: OpJournal }> = []
    for (const name of readdirSync(root)) {
      const dir = join(root, name)
      const journal = readJournalSafe(dir)
      if (journal) out.push({ opId: name, dir, journal })
    }
    return out.sort((a, b) => a.journal.createdAt - b.journal.createdAt)
  }

  private pendingOpIds(checkpointId: string): string[] {
    return this.opFolders(checkpointId).filter((op) => op.journal.status === 'applying' || op.journal.status === 'prepared' || op.journal.status === 'needs-recovery').map((op) => op.opId)
  }

  pendingOps(projectId: string): PendingOpView[] {
    const out: PendingOpView[] = []
    for (const view of this.list(projectId)) {
      for (const op of this.opFolders(view.id)) {
        if (op.journal.status !== 'applying' && op.journal.status !== 'prepared' && op.journal.status !== 'needs-recovery') continue
        out.push({
          opId: op.opId,
          kind: op.journal.kind,
          status: op.journal.status,
          createdAt: op.journal.createdAt,
          updatedAt: op.journal.updatedAt,
          root: op.journal.root,
          checkpointId: view.id,
          comparisonId: null,
          undone: op.journal.undoneBy !== null,
          steps: op.journal.steps.map((step) => ({ path: step.path, action: step.action, status: step.status })),
        })
      }
    }
    return out
  }

  /** Undo a finished restore: every file goes back to the bytes (or absence) it had right before that restore. */
  async undo(input: { projectId: string; id: string; opId?: string | null }): Promise<RestoreOutcome> {
    const { manifest } = this.ownedManifest(input.projectId, input.id)
    return withRootLock(manifest.cwd, async () => {
      const ops = this.opFolders(manifest.id).filter((op) => op.journal.kind === 'restore')
      const target = input.opId ? ops.find((op) => op.opId === input.opId) : ops.filter((op) => op.journal.status === 'done').at(-1)
      if (!target) {
        const alreadyUndone = ops.some((op) => op.journal.undoneBy)
        return this.emptyOutcome(alreadyUndone ? '这次恢复已经撤销过，不能重复撤销' : '没有可撤销的恢复')
      }
      if (target.journal.undoneBy) return this.emptyOutcome('这次恢复已经撤销过，不能重复撤销')
      if (target.journal.status !== 'done') return this.emptyOutcome(`这次恢复没有完成（${target.journal.status}），请先在恢复页处理`)
      const steps = buildUndoSteps(target.journal, target.dir)
      if (!steps.length) return this.emptyOutcome('这次恢复没有写入任何文件，无需撤销')
      if (steps.some((step) => step.action === 'write' && !step.payload)) return this.emptyOutcome('撤销需要的备份对象不完整，没有写入任何文件')
      const undoId = randomUUID()
      const undoDir = join(this.folder(manifest.id), 'ops', undoId)
      const result = applyWriteTransaction({ id: undoId, root: manifest.cwd, opDir: undoDir, kind: 'undo', steps, faults: this.options.faults, busyReason: this.options.directoryBusy?.(manifest.cwd) ??
        (steps.some(step => this.options.hasUnsaved?.(manifest.cwd, step.path)) ? '文件仍有未保存编辑，没有写入' : null), meta: { checkpointId: manifest.id, undoOf: target.opId } })
      if (result.ok) {
        target.journal.undoneBy = result.opId
        target.journal.status = 'undone'
        target.journal.updatedAt = Date.now()
        atomicJson(join(target.dir, 'journal.json'), target.journal)
      }
      return this.toOutcome(result, undoDir)
    })
  }

  /** Continue an operation that was interrupted by a crash or kill. */
  async recover(input: { projectId: string; opId: string; action: 'rollback' | 'keep' }): Promise<RestoreOutcome> {
    for (const view of this.list(input.projectId)) {
      const op = this.opFolders(view.id).find((item) => item.opId === input.opId)
      if (!op) continue
      return withRootLock(op.journal.root, async () => {
        if (input.action === 'rollback' && (this.options.directoryBusy?.(op.journal.root) ||
            op.journal.steps.some(step => this.options.hasUnsaved?.(op.journal.root, step.path)))) {
          return this.emptyOutcome('工作树有运行中的会话或未保存编辑，未回退')
        }
        const result = recoverTransaction({ opDir: op.dir, action: input.action })
        return this.toOutcome(result, op.dir)
      })
    }
    return this.emptyOutcome('没有找到这次操作的记录')
  }

  markReview(id: string, projectId: string, review: 'unreviewed' | 'reviewing' | 'reviewed'): void {
    const { manifest, files } = this.ownedManifest(projectId, id)
    manifest.review = review
    this.saveManifest(manifest, files)
  }

  attachVerification(id: string, status: 'not-run' | 'passed' | 'failed' | 'pending', runIds: string[] = []): void {
    try {
      const { manifest, files } = this.loadManifest(id)
      manifest.verification = status
      manifest.verificationRunIds = [...new Set([...manifest.verificationRunIds, ...runIds])]
      this.saveManifest(manifest, files)
    } catch {
      /* ignore */
    }
  }

  /** Link a verification run to the checkpoint of its turn (turn ids and checkpoint ids are different). */
  attachVerificationForTurn(turnId: string, status: 'not-run' | 'passed' | 'failed' | 'pending', runIds: string[] = []): void {
    const id = this.turnIndex.get(turnId)
    if (id) this.attachVerification(id, status, runIds)
  }

  detail(id: string, projectId: string): { manifest: CheckpointManifest; files: CheckpointFileRecord[]; pendingOps: PendingOpView[] } {
    const { manifest, files } = this.ownedManifest(projectId, id)
    return {
      manifest,
      files,
      pendingOps: this.pendingOps(projectId).filter((op) => op.checkpointId === id),
    }
  }

  /** Read-only comparison of the verified baseline, retained end state and current workspace. */
  previewText(id: string, projectId: string, path: string): RestoreTextPreview {
    const { manifest, files } = this.ownedManifest(projectId, id)
    const file = files.find((item) => item.path === path)
    if (!file) throw studioFailure('not-found', '这个路径不在检查点里', path)
    const guard = new PathGuard(manifest.cwd)
    const readSafe = (source: string, expected?: FileVersion): Buffer | null => {
      try {
        if (unsupportedReason(path, null)) return null
        const stat = lstatSync(source)
        if (!stat.isFile() || stat.size > MAX_OBJECT_BYTES) return null
        const data = readFileSync(source)
        if (expected && !sameVersion(versionOfBytes(data), expected)) return null
        return unsupportedReason(path, data) ? null : data
      } catch {
        return null
      }
    }
    const readObject = (stage: 'before' | 'after', expected: FileVersion) => {
      if (file.skipped || !isCaptured(expected)) return null
      const folder = join(this.folder(manifest.id), stage)
      if (!existsSync(folder) || lstatSync(folder).isSymbolicLink()) return null
      return readSafe(join(folder, objectKey(path)), expected)
    }
    const beforeBytes = readObject('before', file.before)
    const currentTarget = guard.check(path)
    const currentBytes = currentTarget.ok ? readSafe(currentTarget.abs) : null
    const afterBytes = sameVersion(file.before, file.after) ? beforeBytes
      : readObject('after', file.after) ??
        (currentBytes && sameVersion(file.after, versionOfBytes(currentBytes)) ? currentBytes : null)
    const binary = Boolean(file.skipped?.includes('二进制'))
    return {
      path,
      before: beforeBytes && !binary ? clipPreview(beforeBytes).text : null,
      after: afterBytes && !binary ? clipPreview(afterBytes).text : null,
      current: currentBytes && !binary ? clipPreview(currentBytes).text : null,
      binary,
      truncated: [beforeBytes, afterBytes, currentBytes].some((bytes) => bytes !== null && clipPreview(bytes).truncated),
    }
  }
}

function clipPreview(bytes: Buffer): { text: string; truncated: boolean } {
  const text = bytes.toString('utf8')
  let clipped = text.length > RESTORE_PREVIEW_MAX_CHARS ? `${text.slice(0, RESTORE_PREVIEW_MAX_CHARS)}\n…（预览已按 ${RESTORE_PREVIEW_MAX_CHARS} 字符截断，保存的原件完整）` : text
  let truncated = clipped !== text
  const lines = clipped.split('\n')
  if (lines.length > RESTORE_PREVIEW_MAX_LINES) {
    clipped = `${lines.slice(0, RESTORE_PREVIEW_MAX_LINES).join('\n')}\n…（预览已按 ${RESTORE_PREVIEW_MAX_LINES} 行截断，保存的原件完整）`
    truncated = true
  }
  return { text: clipped, truncated }
}

function readJournalSafe(dir: string): OpJournal | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8')) as OpJournal
    return parsed && parsed.formatVersion === 1 && Array.isArray(parsed.steps) ? parsed : null
  } catch {
    return null
  }
}
