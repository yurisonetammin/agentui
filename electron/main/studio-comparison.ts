/**
 * Two-engine comparison: preview → confirmed start → per-lane worktrees and sessions → complete
 * diff from the common baseline → confirmed adoption into the main directory → cleanup (round 4, C1).
 *
 * The baseline is always a full commit id. A preview produces a token over everything the user saw
 * (commit, branch, dirty path set with content digests, task, engines, target directories); starting
 * with a stale token is refused before any worktree or branch exists. Adoption is planned from the
 * complete difference between the baseline commit and the lane's final state — committed, staged,
 * unstaged and untracked — and applied through the shared journaled write transaction.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { FileVersion } from '@shared/checkpoint-plan'
import { MISSING_VERSION, sameVersion } from '@shared/checkpoint-plan'
import type { CompareLaneView, CompareLanesView, ComparePhase, ComparePreviewView, AdoptEntryView, AdoptPreview, AdoptOutcome, AdoptKind, CleanupOutcome, CleanupPreview, PendingOpView } from '@shared/studio-contract'
import { studioFailure } from '@shared/studio-contract'
import { comparisonAdoptBlocker, type CompareLane, type CompareRecord } from '@shared/compare-plan'
import type { GitService } from './git/git-service'
import type { ThreadRunStatus } from '@shared/types'
import { isPathInside, isRealPathInside } from './process-utils'
import { PathGuard, applyWriteTransaction, objectKey, readVersion, recoverTransaction, sha256, unsupportedReason, versionOfBytes, withRootLock, type BlockedEntry, type OpFaultHooks, type OpJournal, type TransactionResult, type WriteStep } from './studio-writes'

export interface ComparisonStore {
  all(): CompareRecord[]
  put(record: CompareRecord): void
}

export interface ComparisonManagerOptions {
  faults?: OpFaultHooks
  directoryBusy?: (cwd: string) => string | null
  hasUnsaved?: (cwd: string, path?: string) => boolean
  threadStatus?: (threadId: string) => { status: ThreadRunStatus; pendingCount: number } | null
  /** Directory for adoption journals and backups (inside the application state directory). */
  opsRoot: string
  /** Re-run the authorised verification steps in the adopted directory. */
  verifyIn?: (projectId: string, cwd: string, comparisonId: string) => Promise<{ state: 'started' | 'pending-authorization' | 'not-configured'; runIds: string[] }>
}

const BRANCH_PREFIX = 'agentui-compare-'
const MAX_ADOPT_FILE_BYTES = 64 * 1024 * 1024
const MAX_PATCH_BYTES = 2 * 1024 * 1024
const RUNNING: ThreadRunStatus[] = ['starting', 'streaming', 'compacting', 'waiting_ui']

interface WorkspaceShape {
  baseline: string
  branch: string | null
  repoRoot: string
  dirtyPaths: string[]
  dirtyDigest: Array<[string, string | null, string, string]>
}

export class ComparisonManager {
  constructor(
    private readonly store: ComparisonStore,
    private readonly git: Pick<GitService, 'getStatus' | 'revParse' | 'createWorktree' | 'removeWorktree' | 'pruneWorktrees' | 'listUntracked' | 'diffNameStatusZ' | 'diffNumstatZ' | 'diffFrom' | 'showFileBytes' | 'deleteComparisonBranch'>,
    private readonly options: ComparisonManagerOptions,
  ) {}

  private record(comparisonId: string): CompareRecord {
    const record = this.store.all().find((item) => item.id === comparisonId)
    if (!record) throw studioFailure('not-found', '这条对比记录不存在', comparisonId)
    return record
  }

  private owned(projectId: string, comparisonId: string): CompareRecord {
    const record = this.record(comparisonId)
    if (record.projectId !== projectId) throw studioFailure('forbidden', '这条对比不属于当前项目', comparisonId)
    return record
  }

  private tokenOf(parts: unknown): string {
    return sha256(Buffer.from(JSON.stringify(parts), 'utf8')).slice(0, 32)
  }

  private async shape(cwd: string): Promise<WorkspaceShape> {
    const status = await this.git.getStatus(cwd)
    if (!status.isRepo || !status.repoRoot) throw studioFailure('unsupported', '对比需要 Git 仓库', cwd)
    const baseline = await this.git.revParse(status.repoRoot, 'HEAD')
    if (!baseline) throw studioFailure('unsupported', '仓库还没有提交，没有可用的基线', cwd)
    const dirty: Array<[string, string | null, string, string]> = []
    for (const change of [...status.changes].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      const abs = resolve(status.repoRoot, change.path)
      // Digest of the real content: two states with the same path list but different bytes differ.
      dirty.push([change.path, existsSync(abs) && statSync(abs).isFile() ? sha256(readFileSync(abs)) : null, change.indexStatus, change.worktreeStatus])
    }
    return { baseline, branch: status.branch, repoRoot: status.repoRoot, dirtyPaths: status.changes.map((change) => change.path), dirtyDigest: dirty }
  }

  private laneDirs(repoRoot: string, engines: readonly string[]): string[] {
    return [join(dirname(repoRoot), `${basename(repoRoot)}.worktrees`, `${BRANCH_PREFIX}x-${engines[0]}`), join(dirname(repoRoot), `${basename(repoRoot)}.worktrees`, `${BRANCH_PREFIX}x-${engines[1]}`)]
  }

  async preview(input: { cwd: string; task: string; engines: [string, string]; configStamp?: string | null }): Promise<ComparePreviewView> {
    if (!input.task?.trim()) throw studioFailure('invalid-input', '先写下要对比的任务')
    if (!Array.isArray(input.engines) || input.engines.length !== 2 || input.engines[0] === input.engines[1]) {
      throw studioFailure('invalid-input', '需要两个不同的已就绪引擎')
    }
    const shape = await this.shape(resolve(input.cwd))
    const token = this.tokenOf({ baseline: shape.baseline, branch: shape.branch, dirty: shape.dirtyDigest, task: input.task, engines: input.engines, config: input.configStamp ?? null, lanes: this.laneDirs(shape.repoRoot, input.engines) })
    return { baseline: shape.baseline, branch: shape.branch, cwd: shape.repoRoot, dirtyPaths: shape.dirtyPaths, task: input.task, engines: [...input.engines] as [string, string], token, laneDirs: this.laneDirs(shape.repoRoot, input.engines) }
  }

  async start(input: { projectId: string; cwd: string; task: string; engines: [string, string]; baseline: string; previewToken?: string | null; configStamp?: string | null }): Promise<CompareRecord> {
    if (!input.task?.trim()) throw studioFailure('invalid-input', '先写下要对比的任务')
    if (!Array.isArray(input.engines) || input.engines.length !== 2 || input.engines[0] === input.engines[1]) {
      throw studioFailure('invalid-input', '需要两个不同的已就绪引擎')
    }
    const shape = await this.shape(resolve(input.cwd))
    if (!/^[0-9a-f]{40}$/.test(input.baseline) || shape.baseline !== input.baseline) {
      throw studioFailure('stale', '基线已经变化（新的提交或切换了分支），需要重新预览')
    }
    // Starting is only allowed on the preview the user confirmed: the same project, branch, baseline,
    // working-tree content, task, engines and lane directories.
    if (!input.previewToken) {
      throw studioFailure('stale', '请先预览这次对比并确认，再创建工作树。没有创建任何工作树。')
    }
    const token = this.tokenOf({ baseline: shape.baseline, branch: shape.branch, dirty: shape.dirtyDigest, task: input.task, engines: input.engines, config: input.configStamp ?? null, lanes: this.laneDirs(shape.repoRoot, input.engines) })
    if (token !== input.previewToken) {
      throw studioFailure('stale', '预览之后项目、分支、工作区内容、任务或引擎有变化，需要重新预览。没有创建任何工作树。')
    }
    const id = randomUUID()
    const record: CompareRecord = {
      formatVersion: 2,
      id,
      projectId: input.projectId,
      cwd: shape.repoRoot,
      task: input.task,
      baseline: shape.baseline,
      dirtyPaths: shape.dirtyPaths,
      engines: [...input.engines] as [string, string],
      worktrees: [],
      adopted: null,
      adoptedAt: null,
      adoptedOpId: null,
      verification: null,
      verificationRunIds: [],
      phase: 'created',
      phaseNote: null,
      createdAt: Date.now(),
    }
    this.store.put(record)
    for (const engine of input.engines) {
      const branch = `${BRANCH_PREFIX}${id.slice(0, 8)}-${engine}`
      record.phase = 'preparing'
      record.phaseNote = `正在为 ${engine} 创建工作树`
      this.store.put(record)
      try {
        const tree = await this.git.createWorktree(shape.repoRoot, branch, record.baseline)
        record.worktrees.push({ engine, path: tree.path, branch: tree.branch ?? branch, threadId: null })
        this.store.put(record)
      } catch (error) {
        // The directory and branch can exist although the command failed (for example a failing
        // post-checkout hook). Keep the real path so cleanup can see it; never leave it untracked.
        const partial = await this.partialLane(shape.repoRoot, branch, engine)
        record.worktrees.push(partial ?? { engine, path: '', branch, threadId: null })
        record.phase = 'failed'
        record.phaseNote = partial
          ? `${engine} 的工作树目录已经出现但没有完成创建，留在记录里，不会自动删除。`
          : `${engine} 的工作树没有建成；已经建成的那一路留在记录里，不会自动删除。`
        this.store.put(record)
        throw studioFailure('failed', `${engine} 的工作树没有建成：${error instanceof Error ? error.message : String(error)}。另一路如果已经建成，会留在记录里，不会自动删除。`, engine)
      }
    }
    record.phase = 'prepared'
    record.phaseNote = null
    this.store.put(record)
    return record
  }

  /** The worktree git registered for a lane branch, when its directory exists. */
  private async partialLane(repoRoot: string, branch: string, engine: string): Promise<CompareLane | null> {
    const status = await this.git.getStatus(repoRoot).catch(() => null)
    const found = status?.worktrees.find((tree) => !tree.isMain && tree.branch === branch && tree.path && existsSync(tree.path))
    return found ? { engine, path: found.path, branch, threadId: null } : null
  }

  attachThread(comparisonId: string, engine: string, threadId: string): CompareRecord {
    const record = this.record(comparisonId)
    const lane = record.worktrees.find((item) => item.engine === engine)
    if (!lane) throw studioFailure('not-found', '对比记录里没有这一路', engine)
    lane.threadId = threadId
    record.phase = 'running'
    this.store.put(record)
    return record
  }

  markPhase(comparisonId: string, phase: ComparePhase, note: string | null = null): CompareRecord {
    const record = this.record(comparisonId)
    record.phase = phase
    record.phaseNote = note
    this.store.put(record)
    return record
  }

  // ── adoption ─────────────────────────────────────────────────────────────

  private async changeList(record: CompareRecord, lane: CompareLane): Promise<Array<{ path: string; oldPath: string | null; kind: AdoptKind }>> {
    const named = await this.git.diffNameStatusZ(lane.path, record.baseline)
    const untracked = await this.git.listUntracked(lane.path)
    const seen = new Set<string>()
    const list: Array<{ path: string; oldPath: string | null; kind: AdoptKind }> = []
    for (const entry of named) {
      if (seen.has(entry.path)) continue
      seen.add(entry.path)
      const letter = entry.status[0]
      const kind: AdoptKind = letter === 'D' ? 'delete' : letter === 'A' ? 'add' : letter === 'R' || letter === 'C' ? 'rename' : 'modify'
      list.push({ path: entry.path, oldPath: entry.oldPath, kind })
    }
    for (const path of untracked) {
      if (seen.has(path)) continue
      seen.add(path)
      list.push({ path, oldPath: null, kind: 'add' })
    }
    return list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  private async plan(projectId: string, comparisonId: string, engine: string, confirmDeletes: readonly string[], unsavedPaths: readonly string[], selectedPaths?: readonly string[]): Promise<AdoptPreview & { record: CompareRecord; lane: CompareLane }> {
    const record = this.owned(projectId, comparisonId)
    const blocker = comparisonAdoptBlocker(record)
    if (blocker) throw studioFailure(blocker.code, blocker.message, comparisonId)
    const lane = record.worktrees.find((item) => item.engine === engine && item.path)
    if (!lane) throw studioFailure('not-found', '这一路没有建成工作树，没有可采用的方案', engine)
    const guard = new PathGuard(record.cwd)
    const laneGuard = new PathGuard(lane.path)
    const confirmed = new Set(confirmDeletes)
    const unsaved = new Set(unsavedPaths)
    const dirty = (path: string) => unsaved.has(path) || this.options.hasUnsaved?.(record.cwd, path)
    const deletionCandidates = new Set<string>()
    const busy = this.options.directoryBusy?.(record.cwd) ?? null
    const baseCache = new Map<string, FileVersion | null>()
    const baseOf = async (path: string): Promise<FileVersion | null> => {
      if (baseCache.has(path)) return baseCache.get(path)!
      const bytes = await this.git.showFileBytes(record.cwd, record.baseline, path)
      const version = bytes ? versionOfBytes(bytes) : null
      baseCache.set(path, version)
      return version
    }
    const entries: AdoptEntryView[] = []
    const block = (path: string, kind: AdoptKind, target: FileVersion, base: FileVersion | null, source: FileVersion | null, reason: string): AdoptEntryView => ({ path, oldPath: null, kind, action: 'blocked', reason, target, base, source, added: null, removed: null, binary: false })
    const numstat = new Map((await this.git.diffNumstatZ(lane.path, record.baseline).catch(() => [])).map((row) => [row.path, row]))
    const stats = (path: string) => {
      const row = numstat.get(path)
      return { added: row?.added ?? null, removed: row?.removed ?? null, binary: row?.added === null && row?.removed === null }
    }
    const changes = await this.changeList(record, lane)
    // Paths outside the user's selection are reported but never written; they are part of the token.
    const selected = selectedPaths === undefined ? null : new Set(selectedPaths)
    const deselect = (entry: AdoptEntryView): AdoptEntryView => (selected === null || selected.has(entry.path) || (entry.action !== 'write' && entry.action !== 'delete') ? entry : { ...entry, action: 'none', reason: '没有选中，不会写入' })
    for (const change of changes) {
      if (change.kind === 'rename' && change.oldPath) {
        // The source side of a rename is a deletion in the main directory.
        const oldTarget = guard.check(change.oldPath)
        const oldBase = await baseOf(change.oldPath)
        const oldVersion = oldTarget.ok ? readVersion(oldTarget.abs) : MISSING_VERSION
        if (!oldTarget.ok) entries.push(block(change.oldPath, 'delete', oldVersion, oldBase, null, oldTarget.reason))
        else if (dirty(change.oldPath)) entries.push(block(change.oldPath, 'delete', oldVersion, oldBase, null, '原路径有未保存编辑'))
        else if (oldVersion.presence === 'missing') entries.push({ path: change.oldPath, oldPath: null, kind: 'delete', action: 'none', target: oldVersion, base: oldBase, source: null, ...stats(change.oldPath) })
        else if (!oldBase || !sameVersion(oldVersion, oldBase)) entries.push(block(change.oldPath, 'delete', oldVersion, oldBase, null, '改名前的原文件在基线之后被改动过；即使确认删除也整组不写'))
        else if (!confirmed.has(change.oldPath)) {
          deletionCandidates.add(change.oldPath)
          entries.push(block(change.oldPath, 'delete', oldVersion, oldBase, null, '改名会删除原路径，需要单独确认删除'))
        }
        else entries.push({ path: change.oldPath, oldPath: null, kind: 'delete', action: 'delete', target: oldVersion, base: oldBase, source: null, ...stats(change.oldPath) })
      }
      const path = change.path
      const target = guard.check(path)
      const base = await baseOf(path)
      const sourceTarget = laneGuard.check(path)
      const sourceBytes = sourceTarget.ok && existsSync(sourceTarget.abs) && statSync(sourceTarget.abs).isFile() ? readFileSync(sourceTarget.abs) : null
      const source = sourceBytes ? versionOfBytes(sourceBytes) : sourceTarget.ok && existsSync(sourceTarget.abs) ? readVersion(sourceTarget.abs) : MISSING_VERSION
      const extra = stats(path)
      const sensitive = sourceBytes ? unsupportedReason(path, sourceBytes) : unsupportedReason(path, null)
      const binary = Boolean(sourceBytes && sourceBytes.includes(0))
      if (dirty(path)) { entries.push(block(path, change.kind, target.ok ? readVersion(target.abs) : MISSING_VERSION, base, source, '工作台里有这个文件的未保存编辑，先保存或放弃再采用')); continue }
      if (sensitive) { entries.push(block(path, change.kind, target.ok ? readVersion(target.abs) : MISSING_VERSION, base, source, sensitive)); continue }
      if (sourceBytes && sourceBytes.length > MAX_ADOPT_FILE_BYTES) { entries.push(block(path, change.kind, target.ok ? readVersion(target.abs) : MISSING_VERSION, base, source, '文件超过采用上限 64MB')); continue }
      if (!target.ok) { entries.push(block(path, change.kind, MISSING_VERSION, base, source, target.reason)); continue }
      const current = readVersion(target.abs)
      if (change.kind === 'delete') {
        if (current.presence === 'missing') { entries.push({ path, oldPath: change.oldPath, kind: 'delete', action: 'none', target: current, base, source, added: extra.added, removed: extra.removed, binary }); continue }
        if (!base || !sameVersion(current, base)) { entries.push(block(path, 'delete', current, base, source, '删除目标在基线之后被改动过；即使确认删除也整组不写')); continue }
        if (!confirmed.has(path)) { deletionCandidates.add(path); entries.push(block(path, 'delete', current, base, source, '删除需要单独确认')); continue }
        entries.push({ path, oldPath: change.oldPath, kind: 'delete', action: 'delete', target: current, base, source, added: extra.added, removed: extra.removed, binary })
        continue
      }
      // add / modify / destination of a rename: the lane file must exist and the target must be untouched since the baseline.
      if (!sourceBytes) { entries.push(block(path, change.kind, current, base, source, '方案里的源文件不可用')); continue }
      if (current.presence === 'missing') {
        if (change.kind === 'modify' && base) {
          // The user removed a file the lane only edited: adopting would recreate what they just deleted.
          entries.push(block(path, change.kind, current, base, source, '目标文件已被删除；采用会把它重新建出来，已停止，没有写入'))
        } else if (change.kind === 'add' || change.kind === 'rename' || base) {
          entries.push({ path, oldPath: change.oldPath, kind: change.kind, action: 'write', target: current, base, source, added: extra.added, removed: extra.removed, binary })
        } else entries.push(block(path, change.kind, current, base, source, '没有基线内容可对照'))
        continue
      }
      if (!base) { entries.push(block(path, change.kind, current, base, source, '目标已有同名文件（基线里没有这个路径），整组不写')); continue }
      if (!sameVersion(current, base)) { entries.push(block(path, change.kind, current, base, source, change.kind === 'modify' ? '目标文件在基线之后被删除或修改过，不会重新创建或覆盖' : '目标文件在基线之后有本地修改，整组不写')); continue }
      if (sameVersion(current, source)) { entries.push({ path, oldPath: change.oldPath, kind: change.kind, action: 'none', target: current, base, source, added: extra.added, removed: extra.removed, binary }); continue }
      entries.push({ path, oldPath: change.oldPath, kind: change.kind, action: 'write', target: current, base, source, added: extra.added, removed: extra.removed, binary })
    }
    for (let index = 0; index < entries.length; index += 1) entries[index] = deselect(entries[index])
    const counts = { write: 0, delete: 0, rename: 0, none: 0, blocked: 0 }
    for (const entry of entries) {
      if (entry.action === 'write' && entry.kind === 'rename') counts.rename += 1
      else counts[entry.action] += 1
    }
    const token = this.tokenOf({ id: record.id, engine, baseline: record.baseline, laneHead: await this.git.revParse(lane.path, 'HEAD'), confirmDeletes: [...confirmDeletes].sort(), selected: selectedPaths === undefined ? null : [...selectedPaths].sort(), entries: entries.map((entry) => [entry.path, entry.action, entry.reason ?? '', entry.target.sha256, entry.target.presence, entry.base?.sha256 ?? null, entry.source?.sha256 ?? null]) })
    return {
      comparisonId: record.id,
      engine,
      baseline: record.baseline,
      cwd: record.cwd,
      lanePath: lane.path,
      token,
      entries,
      counts,
      deletes: entries.filter((entry) => entry.action === 'delete' || deletionCandidates.has(entry.path)).map((entry) => entry.path),
      selectedPaths: selectedPaths === undefined ? null : [...selectedPaths],
      empty: changes.length === 0,
      readOnlyReason: busy,
      record,
      lane,
    }
  }

  async planAdoption(input: { projectId: string; comparisonId: string; engine: string; confirmDeletes?: readonly string[]; unsavedPaths?: readonly string[]; selectedPaths?: readonly string[] }): Promise<AdoptPreview> {
    return this.plan(input.projectId, input.comparisonId, input.engine, input.confirmDeletes ?? [], input.unsavedPaths ?? [], input.selectedPaths)
  }

  async adopt(input: { projectId: string; comparisonId: string; engine: string; token: string; confirmDeletes: readonly string[]; unsavedPaths?: readonly string[]; selectedPaths?: readonly string[] }): Promise<AdoptOutcome> {
    const head = this.owned(input.projectId, input.comparisonId)
    return withRootLock(head.cwd, async () => {
      const plan = await this.plan(input.projectId, input.comparisonId, input.engine, input.confirmDeletes, input.unsavedPaths ?? [], input.selectedPaths)
      const { record, lane } = plan
      const fail = (reason: string, report: string[] = [reason]): AdoptOutcome => ({ ok: false, adopted: false, opId: null, results: [], reason, needsRecovery: false, report, verification: record.verification ?? 'not-configured', verificationRunIds: [] })
      if (plan.token !== input.token) return fail('预览之后方案、目标目录、所选内容或未保存编辑发生了变化，原来的确认已失效。请重新预览。', ['没有写入任何文件：采用预览已过期'])
      if (plan.readOnlyReason) return fail(plan.readOnlyReason)
      if (plan.empty) return fail('这一路相对基线没有任何变化，没有可采用的内容')
      const blocked = plan.entries.filter((entry) => entry.action === 'blocked')
      if (blocked.length) return fail(`有 ${blocked.length} 个路径不能采用，整组一个都没有写入`, blocked.map((entry) => `${entry.path}：${entry.reason}`))
      const actionable = plan.entries.filter((entry) => entry.action === 'write' || entry.action === 'delete')
      if (!actionable.length) return fail('选中方案的内容已经在主目录里，没有需要写入的文件')
      const guard = new PathGuard(record.cwd)
      const laneGuard = new PathGuard(lane.path)
      const steps: WriteStep[] = []
      const problems: BlockedEntry[] = []
      for (const entry of [...actionable].sort((a, b) => (a.action === b.action ? 0 : a.action === 'write' ? -1 : 1))) {
        const target = guard.check(entry.path)
        if (!target.ok) { problems.push({ path: entry.path, reason: target.reason }); continue }
        const current = readVersion(target.abs)
        if (entry.action === 'delete') { steps.push({ path: entry.path, action: 'delete', payload: null, expect: current }); continue }
        const source = laneGuard.check(entry.path)
        if (!source.ok) { problems.push({ path: entry.path, reason: `方案源文件：${source.reason}` }); continue }
        const bytes = readFileSync(source.abs)
        if (sha256(bytes) !== entry.source?.sha256) { problems.push({ path: entry.path, reason: '方案源文件在预览之后发生了变化' }); continue }
        steps.push({ path: entry.path, action: 'write', payload: bytes, expect: current })
      }
      if (problems.length) return fail('整组预检没有通过，主目录一个文件都没有写入', problems.map((item) => `${item.path}：${item.reason}`))
      const opId = randomUUID()
      const opDir = join(this.options.opsRoot, 'comparisons', record.id, opId)
      const result = applyWriteTransaction({ id: opId, root: record.cwd, opDir, kind: 'adopt', steps, faults: this.options.faults, busyReason: this.options.directoryBusy?.(record.cwd) ??
        (steps.some(step => this.options.hasUnsaved?.(record.cwd, step.path)) ? '目标有未保存编辑，未采用' : null), meta: { comparisonId: record.id, engine: input.engine, baseline: record.baseline } })
      if (!result.ok) {
        if (result.needsRecovery) this.store.put({ ...record, phaseNote: `采用中断：${result.reason}` })
        return { ok: false, adopted: false, opId: result.opId, results: result.results, reason: result.reason, needsRecovery: result.needsRecovery, report: result.report, verification: record.verification ?? 'not-configured', verificationRunIds: [] }
      }
      record.adopted = input.engine
      record.adoptedAt = Date.now()
      record.adoptedOpId = result.opId
      record.phase = 'adopted'
      record.phaseNote = null
      this.store.put(record)
      // Re-verify in the adopted directory when the project has authorised steps; never reuse the lane's green light.
      let verification: AdoptOutcome['verification'] = 'not-configured'
      let runIds: string[] = []
      if (this.options.verifyIn) {
        const outcome = await this.options.verifyIn(record.projectId, record.cwd, record.id).catch(() => ({ state: 'not-configured' as const, runIds: [] as string[] }))
        verification = outcome.state
        runIds = outcome.runIds
        record.verification = outcome.state
        record.verificationRunIds = runIds
        this.store.put(record)
      }
      return { ok: true, adopted: true, opId: result.opId, results: result.results, needsRecovery: false, report: result.report, verification, verificationRunIds: runIds }
    })
  }

  // ── lane view ────────────────────────────────────────────────────────────

  async lanes(comparisonId: string): Promise<CompareLanesView> {
    const record = this.record(comparisonId)
    const views: CompareLaneView[] = []
    for (const lane of record.worktrees) {
      if (!lane.path || !existsSync(lane.path)) {
        views.push({ engine: lane.engine, path: lane.path, branch: lane.branch, threadId: lane.threadId, built: false, status: 'missing', pendingCount: 0, changes: [], patch: '', patchTruncated: false, patchBytes: 0, head: null, note: '这一路没有建成' })
        continue
      }
      const status = await this.git.getStatus(lane.path)
      const [named, numstat, untracked, head] = await Promise.all([this.git.diffNameStatusZ(lane.path, record.baseline).catch(() => []), this.git.diffNumstatZ(lane.path, record.baseline).catch(() => []), this.git.listUntracked(lane.path).catch(() => []), this.git.revParse(lane.path, 'HEAD')])
      const stat = new Map(numstat.map((row) => [row.path, row]))
      const changes: CompareLaneView['changes'] = named.map((entry) => ({ path: entry.path, oldPath: entry.oldPath, kind: entry.status[0] === 'D' ? 'delete' : entry.status[0] === 'A' ? 'add' : entry.status[0] === 'R' || entry.status[0] === 'C' ? 'rename' : 'modify', untracked: false, staged: false, added: stat.get(entry.path)?.added ?? null, removed: stat.get(entry.path)?.removed ?? null, binary: stat.get(entry.path)?.added === null && stat.get(entry.path)?.removed === null }))
      const tracked = new Set(named.map((entry) => entry.path))
      for (const path of untracked) {
        if (tracked.has(path)) continue
        const abs = resolve(lane.path, path)
        const bytes = existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs) : null
        changes.push({ path, oldPath: null, kind: 'add', untracked: true, staged: false, added: bytes && !bytes.includes(0) ? bytes.toString('utf8').split(/\r?\n/).length - (bytes.length && bytes[bytes.length - 1] === 10 ? 1 : 0) : null, removed: 0, binary: Boolean(bytes?.includes(0)) })
      }
      let patch = await this.git.diffFrom(lane.path, record.baseline).catch(() => '')
      for (const change of changes) {
        if (!change.untracked || change.binary) continue
        const bytes = readFileSync(resolve(lane.path, change.path))
        patch += `\n--- /dev/null\n+++ b/${change.path}\n@@ -0,0 +1,${change.added ?? 0} @@\n${bytes.toString('utf8').split(/\r?\n/).map((line) => `+${line}`).join('\n')}\n`
      }
      const patchBytes = Buffer.byteLength(patch, 'utf8')
      const truncated = patchBytes > MAX_PATCH_BYTES
      if (truncated) patch = patch.slice(0, MAX_PATCH_BYTES)
      const live = lane.threadId ? this.options.threadStatus?.(lane.threadId) : null
      views.push({
        engine: lane.engine,
        path: lane.path,
        branch: lane.branch,
        threadId: lane.threadId,
        built: true,
        status: live?.status ?? 'idle',
        pendingCount: live?.pendingCount ?? 0,
        changes,
        patch,
        patchTruncated: truncated,
        patchBytes,
        head,
        note: status.isRepo ? null : status.error || '不是 Git 工作树',
      })
    }
    return { id: record.id, task: record.task, baseline: record.baseline, cwd: record.cwd, adopted: record.adopted, adoptedAt: record.adoptedAt, phase: record.phase, verification: record.verification, lanes: views }
  }

  // ── cleanup ──────────────────────────────────────────────────────────────

  private isOwned(record: CompareRecord, lane: CompareLane): { owned: boolean; reason: string | null } {
    const expected = join(dirname(record.cwd), `${basename(record.cwd)}.worktrees`)
    const inside = isPathInside(expected, lane.path) && isRealPathInside(expected, lane.path)
    const branch = lane.branch.startsWith(BRANCH_PREFIX) && lane.branch.includes(record.id.slice(0, 8))
    if (!inside || !branch) return { owned: false, reason: '路径或分支不是本应用为这条对比创建的，不会删除' }
    return { owned: true, reason: null }
  }

  async cleanupPreview(comparisonId: string): Promise<CleanupPreview> {
    const record = this.record(comparisonId)
    const items: CleanupPreview['items'] = []
    for (const lane of record.worktrees) {
      if (!lane.path || !existsSync(lane.path)) {
        items.push({ engine: lane.engine, path: lane.path, branch: lane.branch, exists: false, hasUncommitted: false, running: false, owned: true, halfRemoved: false, keepsBranch: false, impact: '这一路没有建成或已经删除，没有可清理的内容', reason: null })
        continue
      }
      const owned = this.isOwned(record, lane)
      const status = await this.git.getStatus(lane.path).catch(() => null)
      const hasUncommitted = Boolean(status?.changes.length)
      const live = lane.threadId ? this.options.threadStatus?.(lane.threadId) : null
      const running = Boolean(live && RUNNING.includes(live.status))
      const halfRemoved = !status?.isRepo
      // Commits that were not adopted stay reachable on the branch: only the directory goes.
      const branchHead = await this.git.revParse(record.cwd, lane.branch).catch(() => null)
      const keepsBranch = branchHead !== null && branchHead !== record.baseline
      const impact = keepsBranch ? `删除工作树目录；分支 ${lane.branch} 有未采用的提交，会保留` : `删除工作树目录和分支 ${lane.branch}（分支与基线相同，没有新提交）`
      const reason = !owned.owned ? owned.reason : this.options.hasUnsaved?.(lane.path) ? '有未保存编辑，不能清理' : hasUncommitted ? '还有未提交的内容，没有删除' : running ? '这一路的会话还在运行，没有删除' : null
      items.push({ engine: lane.engine, path: lane.path, branch: lane.branch, exists: true, hasUncommitted, running, owned: owned.owned, halfRemoved, keepsBranch, impact, reason })
    }
    const token = this.tokenOf({ id: record.id, phase: record.phase, items: items.map((item) => [item.engine, item.path, item.exists, item.hasUncommitted, item.running, item.owned, item.halfRemoved, item.keepsBranch]) })
    return { comparisonId: record.id, token, items, blocked: items.filter((item) => item.reason).length }
  }

  async cleanup(comparisonId: string, input: { token: string }): Promise<CleanupOutcome> {
    const record = this.record(comparisonId)
    const preview = await this.cleanupPreview(comparisonId)
    if (preview.token !== input.token) return { ok: false, removed: [], branches: [], reason: '清理预览之后状态有变化，请重新查看影响' }
    if (preview.blocked) return { ok: false, removed: [], branches: [], reason: `有 ${preview.blocked} 路不能清理：${preview.items.filter((item) => item.reason).map((item) => `${item.engine}：${item.reason}`).join('；')}` }
    const removed: string[] = []
    const branches: string[] = []
    for (const lane of record.worktrees) {
      if (!lane.path || !existsSync(lane.path)) continue
      try {
        await this.removeLane(record, lane)
      } catch (error) {
        this.store.put({ ...record, phase: 'failed', phaseNote: `${lane.engine} 的工作树没有删掉：${error instanceof Error ? error.message : String(error)}` })
        return { ok: false, removed, branches, reason: `${lane.engine} 的工作树没有删掉：${error instanceof Error ? error.message : String(error)}` }
      }
      removed.push(lane.path)
      lane.path = ''
      // Progress is persisted after every removal so a restart can continue with the remaining lane.
      this.store.put(record)
      const head = await this.git.revParse(record.cwd, lane.branch).catch(() => null)
      if (head && head === record.baseline) {
        await this.git.deleteComparisonBranch(record.cwd, lane.branch).catch(() => undefined)
        branches.push(lane.branch)
      }
    }
    this.store.put({ ...record, phase: 'cleaned', phaseNote: null })
    return { ok: true, removed, branches }
  }

  /** Remove one lane directory. Ownership is checked again on the real path right before the delete. */
  private async removeLane(record: CompareRecord, lane: CompareLane): Promise<void> {
    const owned = this.isOwned(record, lane)
    if (!owned.owned) throw new Error(owned.reason ?? '路径或分支不是本应用为这条对比创建的')
    try {
      await this.git.removeWorktree(record.cwd, lane.path, false)
    } catch (error) {
      // git deletes the files one by one; when another program holds one of them the directory is
      // left behind. While its .git file is still there this is reported for a later retry; a
      // remainder without .git is finished below (it is inside this comparison's own worktree root).
      if (!existsSync(lane.path) || existsSync(join(lane.path, '.git'))) throw error
    }
    if (existsSync(lane.path)) {
      await this.git.pruneWorktrees(record.cwd).catch(() => undefined)
      rmSync(lane.path, { recursive: true, force: true })
    }
  }

  /** Drop records whose worktrees are all gone; nothing on disk is touched. */
  clearFinished(projectId: string): number {
    let removed = 0
    for (const record of this.store.all()) {
      if (record.projectId !== projectId) continue
      if (record.worktrees.some((lane) => lane.path && existsSync(lane.path))) continue
      if (record.phase !== 'cleaned' && record.phase !== 'failed' && record.phase !== 'adopted') continue
      this.store.put({ ...record, phase: 'cleaned' })
      removed += 1
    }
    return removed
  }

  /** Adoptions of one comparison are journaled under `<opsRoot>/comparisons/<id>/<opId>`. */
  opsRoot(record: CompareRecord): string {
    return join(this.options.opsRoot, 'comparisons', record.id)
  }

  pendingOps(projectId: string): PendingOpView[] {
    const out: PendingOpView[] = []
    for (const record of this.store.all().filter((item) => item.projectId === projectId)) {
      const root = this.opsRoot(record)
      if (!existsSync(root)) continue
      for (const name of readdirSync(root)) {
        const journal = readJournal(join(root, name))
        if (!journal || (journal.status !== 'applying' && journal.status !== 'prepared' && journal.status !== 'needs-recovery')) continue
        out.push({ opId: name, kind: journal.kind, status: journal.status, createdAt: journal.createdAt, updatedAt: journal.updatedAt, root: journal.root, checkpointId: null, comparisonId: record.id, undone: journal.undoneBy !== null, steps: journal.steps.map((step) => ({ path: step.path, action: step.action, status: step.status })) })
      }
    }
    return out
  }

  async recoverOp(input: { projectId: string; opId: string; action: 'rollback' | 'keep' }): Promise<TransactionResult> {
    for (const record of this.store.all().filter((item) => item.projectId === input.projectId)) {
      const dir = join(this.opsRoot(record), input.opId)
      if (!existsSync(join(dir, 'journal.json'))) continue
      return withRootLock(record.cwd, async () => {
        if (input.action === 'rollback' && (this.options.directoryBusy?.(record.cwd) || this.options.hasUnsaved?.(record.cwd))) {
          throw studioFailure('forbidden', '工作树有运行中的会话或未保存编辑，未回退')
        }
        const result = recoverTransaction({ opDir: dir, action: input.action })
        if (result.ok) this.store.put({ ...this.record(record.id), phaseNote: null })
        return result
      })
    }
    return { ok: false, opId: null, journalFile: null, results: [], blocked: [{ path: '*', reason: '没有找到这次操作的记录' }], reason: '没有找到这次操作的记录', needsRecovery: true, report: ['没有找到这次操作的记录'], zeroWrites: true }
  }

  objectKeyFor(path: string): string {
    return objectKey(path)
  }
}

function readJournal(dir: string): OpJournal | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8')) as OpJournal
    return parsed && parsed.formatVersion === 1 && Array.isArray(parsed.steps) ? parsed : null
  } catch {
    return null
  }
}
