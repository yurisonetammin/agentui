/**
 * StudioService — the main-process home of project verification, turn checkpoints, two-engine
 * comparison, project memory and workflow templates (round 4).
 *
 * It owns `studio.json` (versioned, atomically written), delegates checkpoint and comparison work
 * to CheckpointManager / ComparisonManager and runs verification commands through TerminalService.
 * Every write to a user's working tree goes through the journaled transaction in studio-writes.ts.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { decideVerificationRun, fingerprintSteps, normalizeVerificationSteps, type VerificationStep } from '@shared/verification'
import type { TrustPreset } from '@shared/tool-policy'
import { TRUST_PRESET_LABELS } from '@shared/tool-policy'
import { TURN_OUTCOME_LABELS } from '@shared/types'
import type { ThreadRunStatus, TurnOutcome } from '@shared/types'
import { extractMemoryCandidates, isMemoryKind, memoryKey, memoryHasSecret, normalizeMemoryDraft, validateMemoryBody, type MemoryKind, type ProjectMemory } from '@shared/project-memory'
import { normalizeCompareRecord, type CompareRecord } from '@shared/compare-plan'
import type {
  AdoptOutcome,
  AdoptPreview,
  CheckpointCaptureOutcome,
  CheckpointDetailView,
  CheckpointListView,
  CleanupOutcome,
  CleanupPreview,
  CompareLanesView,
  ComparePhase,
  ComparePreviewView,
  MemoryUpdateView,
  MemoryView,
  PendingOpView,
  RestoreOutcome,
  RestorePreview,
  RestoreTextPreview,
  RetentionPolicyView,
  RunStepsOutcome,
  RunVerificationOutcome,
  StudioFailure,
  VerificationEvent,
  VerificationResultView,
  VerificationRunStatus,
  VerificationSnapshot,
  WriteStepOutcome,
} from '@shared/studio-contract'
import { studioFailure } from '@shared/studio-contract'
import type { GitService } from './git/git-service'
import type { TerminalService } from './terminal-service'
import { CheckpointManager, type CheckpointManifest } from './studio-checkpoints'
import { ComparisonManager } from './studio-comparison'
import { sha256, type OpFaultHooks } from './studio-writes'

const FORMAT_VERSION = 4
const MAX_RESULTS = 200
const MAX_OUTPUT_KEPT = 20_000
const MAX_OUTPUT_BUFFERED = 200_000
const MAX_FIRED_TURNS = 400
const HASH_CONCURRENCY = 16


export interface VerificationResultRecord {
  id: string
  projectId: string
  cwd: string
  threadId: string | null
  turnId: string | null
  stepId: string | null
  name: string
  command: string
  startedAt: number
  finishedAt: number
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  status: VerificationRunStatus
  summary: string
  output: string
  outputTruncated: boolean
  head: string | null
  /** Workspace fingerprint before the process started, after it exited, and the stored flag. */
  startStamp: string | null
  endStamp: string | null
  stale?: boolean
}

interface ProjectVerificationConfig {
  projectId: string
  enabled: boolean
  steps: VerificationStep[]
  approvedFingerprint: string | null
  cwd?: string
  /** What was approved, kept so the user can be told which part of it changed. */
  approved?: { cwd: string; preset: string; stepCount: number } | null
}

interface StudioFile {
  formatVersion?: number
  verification: ProjectVerificationConfig[]
  results: VerificationResultRecord[]
  memories: ProjectMemory[]
  comparisons: CompareRecord[]
  templateBodies: Record<string, string>
  templateVariables?: Record<string, Record<string, string>>
  keepCheckpointSource: Record<string, boolean>
}

export interface StudioOptions {
  /** Test-only fault hooks for write transactions. Not reachable through IPC. */
  faults?: OpFaultHooks
  /** Test-only shorter run limit, so the production timeout and cleanup path can be exercised quickly. */
  verificationTimeoutMs?: number
  /** Test-only: slows the turn baseline capture (see CheckpointManagerOptions). */
  captureDelayMs?: number
  /** Registered directories of a project: the project path and its worktrees. An empty list means the project does not exist. */
  projectRoots?: (projectId: string) => string[]
  /** Reason a directory cannot be written right now (a session is running in it), or null. */
  directoryBusy?: (cwd: string) => string | null
  hasUnsaved?: (cwd: string, path?: string) => boolean
  threadBelongsTo?: (threadId: string, projectId: string) => boolean
  threadStatus?: (threadId: string) => { status: ThreadRunStatus; pendingCount: number } | null
  /** Whether an engine can be launched now; a comparison needs both engines ready before anything is created. */
  engineReady?: (engine: string) => boolean
  onVerificationEvent?: (event: VerificationEvent) => void
}

interface ActiveRun {
  runId: string
  projectId: string
  cwd: string
  stepId: string
  name: string
  command: string
  threadId: string | null
  turnId: string | null
  automatic: boolean
  groupId: string | null
  head: string | null
  startedAt: number
  startStamp: string | null
  output: string
  outputTruncated: boolean
  /** True once the process exited and the end stamp is being taken; late output is ignored. */
  settling: boolean
}

interface RunExit {
  code: number | null
  timedOut: boolean
  cancelled: boolean
}

function emptyFile(): StudioFile {
  return { verification: [], results: [], memories: [], comparisons: [], templateBodies: {}, templateVariables: {}, keepCheckpointSource: {} }
}

function samePath(a: string, b: string): boolean {
  const key = (value: string) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
  try {
    return key(realpathSync(a)) === key(realpathSync(b))
  } catch {
    return key(a) === key(b)
  }
}

export class StudioService {
  private data: StudioFile
  /** Name of the preserved copy when studio.json could not be parsed. */
  damagedFile: string | null = null
  private readonly runs = new Map<string, ActiveRun>()
  /** Project → group id of the step group currently running in it; a second group is refused. */
  private readonly activeGroups = new Map<string, string>()
  private readonly cancelledRuns = new Set<string>()
  private readonly firedTurns = new Set<string>()
  private readonly runWaiters = new Map<string, (exit: RunExit) => void>()
  private readonly finishedRuns = new Map<string, RunExit>()
  private readonly verificationListeners = new Set<(event: VerificationEvent) => void>()
  private readonly hashCache = new Map<string, string>()
  private readonly checkpoints: CheckpointManager
  private readonly comparisons: ComparisonManager

  constructor(
    readonly stateFile: string,
    private readonly terminal: TerminalService,
    private readonly git: GitService,
    private readonly trustForProject: (projectId: string) => TrustPreset,
    private readonly options: StudioOptions = {},
  ) {
    const loaded = this.load()
    this.data = loaded.data
    this.damagedFile = loaded.damaged
    this.terminal.listen({
      onOutput: (event) => {
        const run = this.runs.get(event.runId)
        if (!run) return
        if (run.output.length < MAX_OUTPUT_BUFFERED) run.output = `${run.output}${event.text}`.slice(0, MAX_OUTPUT_BUFFERED)
        else run.outputTruncated = true
        this.emit({ type: 'output', runId: event.runId, text: event.text, stream: event.stream })
      },
      onExit: (event) => {
        const run = this.runs.get(event.runId)
        if (!run) return
        void this.settleRun(run, { code: event.code, timedOut: event.timedOut, cancelled: this.cancelledRuns.delete(event.runId) || event.cancelled === true })
      },
    })
    this.checkpoints = new CheckpointManager(this.stateDir, this.git, {
      faults: options.faults,
      directoryBusy: options.directoryBusy,
      hasUnsaved: options.hasUnsaved,
      retentionFor: (projectId) => this.data.keepCheckpointSource[projectId] === true,
      captureDelayMs: options.captureDelayMs,
    })
    this.comparisons = new ComparisonManager(
      {
        all: () => this.data.comparisons,
        put: (record) => {
          this.data.comparisons = [record, ...this.data.comparisons.filter((item) => item.id !== record.id)]
          this.save()
        },
      },
      this.git,
      {
        faults: options.faults,
        directoryBusy: options.directoryBusy,
        hasUnsaved: options.hasUnsaved,
        threadStatus: (threadId) => {
          if (options.threadStatus) return options.threadStatus(threadId)
          return null
        },
        opsRoot: join(this.stateDir, 'ops'),
        verifyIn: async (projectId, cwd, comparisonId) => this.verifyAfterAdopt(projectId, cwd, comparisonId),
      },
    )
    // Turns that were open when the app last quit are closed with the state found now.
    this.ready = this.checkpoints.closeInterrupted()
  }

  /** Resolves with the ids of checkpoints that were still open after a restart and are now closed. */
  readonly ready: Promise<string[]>

  private get stateDir(): string {
    return dirname(this.stateFile)
  }

  // ── storage ──────────────────────────────────────────────────────────────

  private load(): { data: StudioFile; damaged: string | null } {
    const file = join(this.stateDir, 'studio.json')
    if (!existsSync(file)) return { data: emptyFile(), damaged: null }
    let raw: Partial<StudioFile>
    const preserveDamaged = () => {
      const damaged = `${file}.damaged-${Date.now()}`
      try {
        renameSync(file, damaged)
      } catch {
        /* the unreadable file stays; the next save writes a new one atomically */
      }
      return { data: emptyFile(), damaged }
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      // A syntactically valid JSON value is not necessarily a studio file: `null`, arrays or
      // entries like `comparisons: [null]` are isolated exactly like broken JSON.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return preserveDamaged()
      const record = parsed as Record<string, unknown>
      for (const key of ['verification', 'results', 'memories', 'comparisons'] as const) {
        const value = record[key]
        if (value === undefined) continue
        if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) return preserveDamaged()
      }
      raw = record as Partial<StudioFile>
    } catch {
      // Keep the unreadable original; it is never overwritten in place.
      return preserveDamaged()
    }
    const data: StudioFile = {
      formatVersion: FORMAT_VERSION,
      verification: Array.isArray(raw.verification)
        ? raw.verification.filter((item) => item && typeof item.projectId === 'string').map((item) => ({ ...item, steps: Array.isArray(item.steps) ? item.steps : [] }))
        : [],
      results: Array.isArray(raw.results) ? raw.results.filter((item) => item && typeof item.id === 'string') : [],
      memories: Array.isArray(raw.memories) ? raw.memories.filter((item) => item && typeof item.id === 'string' && typeof item.body === 'string') : [],
      comparisons: Array.isArray(raw.comparisons) ? raw.comparisons.map((item) => normalizeCompareRecord(item as unknown as Record<string, unknown>)) : [],
      templateBodies: raw.templateBodies && typeof raw.templateBodies === 'object' ? raw.templateBodies : {},
      templateVariables: raw.templateVariables && typeof raw.templateVariables === 'object' ? raw.templateVariables : {},
      keepCheckpointSource: raw.keepCheckpointSource && typeof raw.keepCheckpointSource === 'object' ? raw.keepCheckpointSource : {},
    }
    return { data, damaged: null }
  }

  private save(): void {
    mkdirSync(this.stateDir, { recursive: true })
    const file = join(this.stateDir, 'studio.json')
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ ...this.data, formatVersion: FORMAT_VERSION }))
    renameSync(tmp, file)
  }

  storageInfo(): { file: string; formatVersion: number; damagedFile: string | null; checkpoints: string; ops: string } {
    return { file: join(this.stateDir, 'studio.json'), formatVersion: FORMAT_VERSION, damagedFile: this.damagedFile, checkpoints: this.checkpoints.root, ops: join(this.stateDir, 'ops') }
  }

  /** Remove everything stored for one project. Worktrees that still exist are refused, never deleted. */
  clearProjectData(projectId: string): { removed: { checkpoints: number; memories: number; results: number; comparisons: number }; refused: string[] } {
    const refused = this.data.comparisons.filter((item) => item.projectId === projectId && item.worktrees.some((lane) => lane.path && existsSync(lane.path))).map((item) => item.id)
    if (refused.length) return { removed: { checkpoints: 0, memories: 0, results: 0, comparisons: 0 }, refused }
    const checkpoints = this.checkpoints.clear(projectId, 'all').removed
    const memories = this.data.memories.filter((item) => item.projectId === projectId).length
    const results = this.data.results.filter((item) => item.projectId === projectId).length
    const comparisons = this.data.comparisons.filter((item) => item.projectId === projectId).length
    this.data.memories = this.data.memories.filter((item) => item.projectId !== projectId)
    this.data.results = this.data.results.filter((item) => item.projectId !== projectId)
    this.data.comparisons = this.data.comparisons.filter((item) => item.projectId !== projectId)
    this.data.verification = this.data.verification.filter((item) => item.projectId !== projectId)
    delete this.data.keepCheckpointSource[projectId]
    this.save()
    return { removed: { checkpoints, memories, results, comparisons }, refused }
  }

  // ── verification ─────────────────────────────────────────────────────────

  private emit(event: VerificationEvent): void {
    this.options.onVerificationEvent?.(event)
    for (const listener of this.verificationListeners) listener(event)
  }

  onVerificationEvent(listener: (event: VerificationEvent) => void): () => void {
    this.verificationListeners.add(listener)
    return () => this.verificationListeners.delete(listener)
  }

  private approvalCurrent(config: ProjectVerificationConfig): boolean {
    return config.approvedFingerprint !== null && config.approvedFingerprint === fingerprintSteps(config.steps, config.cwd ?? '', this.trustForProject(config.projectId))
  }

  /** The user-facing reason the approval no longer covers the current configuration. */
  private approvalNote(config: ProjectVerificationConfig): string | null {
    if (this.approvalCurrent(config)) return null
    if (!config.steps.length) return '还没有已保存的步骤'
    const approved = config.approved
    if (!approved) return '步骤、命令或目录修改后还没有重新确认；确认之前不会自动运行'
    const preset = this.trustForProject(config.projectId)
    if (approved.preset !== preset) return `信任策略已从「${TRUST_PRESET_LABELS[approved.preset as TrustPreset] ?? approved.preset}」变为「${TRUST_PRESET_LABELS[preset]}」，需要重新确认`
    if (approved.cwd !== config.cwd) return '验证目录已变化，需要重新确认'
    if (approved.stepCount !== config.steps.length) return `步骤数量已从 ${approved.stepCount} 变为 ${config.steps.length}，需要重新确认`
    return '步骤内容或顺序已变化，需要重新确认'
  }

  private verificationConfig(projectId: string): ProjectVerificationConfig {
    return this.data.verification.find((item) => item.projectId === projectId) ?? { projectId, enabled: false, steps: [], approvedFingerprint: null }
  }

  private resultView(result: VerificationResultRecord, freshness: VerificationResultView['freshness']): VerificationResultView {
    return {
      id: result.id,
      projectId: result.projectId,
      cwd: result.cwd,
      threadId: result.threadId,
      turnId: result.turnId,
      stepId: result.stepId,
      name: result.name,
      command: result.command,
      status: result.status,
      summary: result.summary,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      durationMs: Math.max(0, result.finishedAt - result.startedAt),
      freshness,
      head: result.head,
      outputTruncated: result.outputTruncated,
      output: result.output,
    }
  }

  private snapshot(projectId: string, freshnessOf: (result: VerificationResultRecord) => VerificationResultView['freshness']): VerificationSnapshot {
    const config = this.verificationConfig(projectId)
    return {
      config: {
        projectId,
        enabled: config.enabled,
        steps: config.steps.map((step) => ({ ...step })),
        approvedFingerprint: config.approvedFingerprint,
        approvalCurrent: this.approvalCurrent(config),
        approvalNote: this.approvalNote(config),
        cwd: config.cwd ?? null,
        preset: this.trustForProject(projectId),
      },
      results: this.data.results.filter((item) => item.projectId === projectId).map((item) => this.resultView(item, freshnessOf(item))),
      running: [...this.runs.values()].filter((run) => run.projectId === projectId).map((run) => ({ runId: run.runId, stepId: run.stepId, name: run.name, command: run.command, startedAt: run.startedAt })),
      note: '验证由工作台直接执行，Agent 的工具审批不能代替这里的授权。自动验证默认关闭，配置、目录或信任策略变化后需要重新确认。',
    }
  }

  /** Full workspace fingerprint: commit, index entries and the content of every tracked and untracked (non-ignored) file. */
  async computeWorkspaceStamp(cwd: string): Promise<string | null> {
    try {
      const head = (await this.git.revParse(cwd, 'HEAD')) ?? 'none'
      const [entries, tracked, untracked] = await Promise.all([this.git.indexEntries(cwd), this.git.listTracked(cwd), this.git.listUntracked(cwd)])
      const index = entries.map((entry) => `${entry.mode} ${entry.oid} ${entry.stage}\t${entry.path}`).join('\n')
      const paths = [...new Set([...tracked, ...untracked])].sort()
      const digests = new Array<string>(paths.length)
      let cursor = 0
      const worker = async () => {
        for (let index2 = cursor++; index2 < paths.length; index2 = cursor++) {
          digests[index2] = await this.digestFile(resolve(cwd, paths[index2]!))
        }
      }
      await Promise.all(Array.from({ length: Math.min(HASH_CONCURRENCY, paths.length) }, worker))
      const hash = createHash('sha256')
      hash.update(`${head}\n${sha256(Buffer.from(index, 'utf8'))}\n`)
      for (let index2 = 0; index2 < paths.length; index2 += 1) hash.update(`${paths[index2]}:${digests[index2] ?? 'error'}\n`)
      return hash.digest('hex')
    } catch {
      return null
    }
  }

  private async digestFile(abs: string): Promise<string> {
    try {
      const st = await stat(abs)
      if (!st.isFile()) return `type:${st.isDirectory() ? 'dir' : 'other'}:${st.size}`
      const key = `${abs}|${st.size}|${st.mtimeMs}`
      const cached = this.hashCache.get(key)
      if (cached) return cached
      const bytes = await readFile(abs)
      const digest = `${bytes.length}:${sha256(bytes)}`
      if (this.hashCache.size > 50_000) this.hashCache.clear()
      this.hashCache.set(key, digest)
      return digest
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error'
    }
  }

  async verification(projectId: string): Promise<VerificationSnapshot> {
    return this.refreshVerification(projectId)
  }

  async refreshVerification(projectId: string): Promise<VerificationSnapshot> {
    const stamps = new Map<string, string | null>()
    for (const result of this.data.results.filter((item) => item.projectId === projectId)) {
      if (!stamps.has(result.cwd)) stamps.set(result.cwd, await this.computeWorkspaceStamp(result.cwd))
    }
    return this.snapshot(projectId, (result) => {
      if (!result.endStamp || !result.startStamp) return 'unknown'
      if (result.startStamp !== result.endStamp) return 'stale'
      const current = stamps.get(result.cwd)
      return current === undefined || current === null ? 'unknown' : current === result.endStamp ? 'current' : 'stale'
    })
  }

  saveVerification(projectId: string, rawSteps: VerificationStep[] | unknown, enabled: boolean, approve: boolean, cwd: string): VerificationSnapshot {
    if (typeof projectId !== 'string' || !projectId.trim()) throw studioFailure('invalid-input', '缺少项目')
    const steps = normalizeVerificationSteps(rawSteps)
    if (typeof cwd !== 'string' || !cwd.trim()) throw studioFailure('invalid-input', '缺少验证目录')
    let root: string
    try {
      root = realpathSync(resolve(cwd))
      if (!statSync(root).isDirectory()) throw new Error('not a directory')
    } catch {
      throw studioFailure('invalid-input', '验证目录不存在或不是目录', cwd)
    }
    if (this.options.projectRoots) this.ownedProjectRoot(projectId, root)
    const current = this.data.verification.find((item) => item.projectId === projectId)
    const fingerprint = fingerprintSteps(steps, root, this.trustForProject(projectId))
    // Approval covers exactly one content: it survives a save only when what is saved now has the
    // same fingerprint as what was approved (a change of whitespace alone does not revoke it).
    const stillApproved = approve === true || (current !== undefined && current.approvedFingerprint !== null && current.approvedFingerprint === fingerprint)
    const next: ProjectVerificationConfig = {
      projectId,
      cwd: root,
      // Saving never changes the automatic switch the user chose; approval is only kept when the
      // approved content is unchanged, and automatic runs stay blocked until it is re-confirmed.
      enabled: enabled === true,
      steps,
      approvedFingerprint: stillApproved ? fingerprint : null,
      // The parts of the last approval are kept, so the panel can say which part changed.
      approved: stillApproved ? { cwd: root, preset: this.trustForProject(projectId), stepCount: steps.length } : (current?.approved ?? null),
    }
    const previous = this.data.verification
    this.data.verification = previous.filter((item) => item.projectId !== projectId).concat(next)
    try {
      this.save()
    } catch (error) {
      this.data.verification = previous
      throw error
    }
    this.emit({ type: 'config', projectId })
    return this.snapshot(projectId, () => 'unknown')
  }

  /** The one directory a run may start in: the saved directory, and only when it is registered to the project. */
  private authorizedRoot(projectId: string, cwd: string, config: ProjectVerificationConfig): string {
    if (typeof cwd !== 'string' || !cwd.trim() || !existsSync(cwd)) throw studioFailure('invalid-input', '工作目录不存在', cwd)
    const target = realpathSync(resolve(cwd))
    if (!statSync(target).isDirectory()) throw studioFailure('invalid-input', '工作目录不是目录', cwd)
    const roots = this.options.projectRoots ? this.options.projectRoots(projectId) : config.cwd ? [config.cwd] : []
    if (this.options.projectRoots && roots.length === 0) throw studioFailure('not-found', '项目不存在，没有启动验证', projectId)
    const saved = config.cwd ? realpathSync(config.cwd) : null
    if (!saved || !samePath(saved, target) || !roots.some((item) => existsSync(item) && samePath(item, target))) {
      throw studioFailure('forbidden', '目录不属于这个项目已登记的目录或工作树，没有启动', cwd)
    }
    return target
  }

  async runVerification(input: {
    projectId: string
    cwd: string
    stepId: string
    automatic?: boolean
    acknowledgedHighRisk?: boolean
    acknowledgedCommand?: string | null
    expectedCommand?: string
    threadId?: string | null
    turnId?: string | null
    groupId?: string | null
  }): Promise<RunVerificationOutcome> {
    const config = this.data.verification.find((item) => item.projectId === input.projectId)
    const step = config?.steps.find((item) => item.id === input.stepId)
    if (!step) throw studioFailure('not-found', '验证步骤不存在', input.stepId)
    if (typeof input.expectedCommand === 'string' && input.expectedCommand !== step.command) {
      return { started: false, reason: '编辑还没保存，没有执行旧命令。请先保存，或使用保存并运行。' }
    }
    const automatic = input.automatic === true
    let turnKey = ''
    if (automatic) {
      if (!config?.enabled) return { started: false, reason: '自动验证没有启用' }
      if (!this.approvalCurrent(config)) return { started: false, reason: '授权已失效：配置、目录或信任策略有变化，需要重新确认后才会自动运行' }
      turnKey = `${input.projectId}:${input.turnId ?? ''}:${step.id}`
      if (input.turnId && this.firedTurns.has(turnKey)) return { started: false, reason: '这个回合已经触发过验证' }
    }
    let root: string
    try {
      root = this.authorizedRoot(input.projectId, input.cwd, config!)
    } catch (error) {
      const failure = error as StudioFailure
      const reason = failure.message ?? '目录不可用，没有启动'
      if (automatic) this.recordRefused(input, step, reason)
      return { started: false, reason }
    }
    const decision = decideVerificationRun({
      command: step.command,
      preset: this.trustForProject(input.projectId),
      automatic,
      acknowledgedHighRisk: input.acknowledgedHighRisk,
      acknowledgedCommand: input.acknowledgedCommand ?? null,
    })
    if (!decision.allowed) {
      if (automatic) this.recordRefused(input, step, decision.reason)
      return { started: false, reason: decision.reason }
    }
    if (turnKey) {
      this.firedTurns.add(turnKey)
      if (this.firedTurns.size > MAX_FIRED_TURNS) this.firedTurns.delete(this.firedTurns.values().next().value as string)
    }
    const preset = this.trustForProject(input.projectId)
    const startStamp = await this.computeWorkspaceStamp(root)
    const head = (await this.git.revParse(root, 'HEAD').catch(() => null)) ?? null
    let runId: string
    try {
      // The workspace stamp and Git reads above are asynchronous. Recheck the
      // exact saved configuration and directory immediately before spawning.
      const live = this.data.verification.find(item => item.projectId === input.projectId)
      if (!live || live !== config || this.trustForProject(input.projectId) !== preset ||
          (automatic && (!live.enabled || !this.approvalCurrent(live)))) {
        return { started: false, reason: '验证配置或权限在准备期间已变化，没有启动命令' }
      }
      if (!samePath(this.authorizedRoot(input.projectId, input.cwd, live), root)) {
        return { started: false, reason: '工作目录已变化，没有启动命令' }
      }
      runId = this.terminal.start(root, step.command, this.options.verificationTimeoutMs)
    } catch (error) {
      return { started: false, reason: error instanceof Error ? error.message : String(error) }
    }
    this.runs.set(runId, {
      runId,
      projectId: input.projectId,
      cwd: root,
      stepId: step.id,
      name: step.name,
      command: step.command,
      threadId: input.threadId ?? null,
      turnId: input.turnId ?? null,
      automatic,
      groupId: input.groupId ?? null,
      head,
      startedAt: Date.now(),
      startStamp,
      output: '',
      outputTruncated: false,
      settling: false,
    })
    this.emit({ type: 'started', runId, projectId: input.projectId, stepId: step.id, name: step.name, command: step.command, cwd: root, startedAt: Date.now() })
    return { started: true, runId }
  }

  /** A refused automatic run is recorded and pushed like any other result, so the refusal can be seen without reopening. */
  private recordRefused(input: { projectId: string; cwd: string; stepId: string; threadId?: string | null; turnId?: string | null }, step: VerificationStep, reason: string): void {
    const now = Date.now()
    const result: VerificationResultRecord = {
      id: randomUUID(), projectId: input.projectId, cwd: input.cwd, threadId: input.threadId ?? null, turnId: input.turnId ?? null, stepId: step.id,
      name: step.name, command: step.command, startedAt: now, finishedAt: now, exitCode: null, timedOut: false, cancelled: false,
      status: 'rejected', summary: `已拒绝：${reason}`, output: '', outputTruncated: false, head: null, startStamp: null, endStamp: null,
    }
    this.data.results.unshift(result)
    this.data.results = this.data.results.slice(0, MAX_RESULTS)
    this.save()
    this.emit({ type: 'finished', result: this.resultView(result, 'unknown') })
  }

  private async settleRun(run: ActiveRun, exit: RunExit): Promise<void> {
    if (run.settling || !this.runs.has(run.runId)) return
    // The run stays listed until its result is stored: it never vanishes between "running" and "finished".
    run.settling = true
    const endStamp = await this.computeWorkspaceStamp(run.cwd).catch(() => null)
    const status: VerificationRunStatus = exit.timedOut ? 'timed-out' : exit.cancelled ? 'cancelled' : exit.code === 0 ? 'passed' : 'failed'
    const summary = status === 'passed' ? '通过' : status === 'timed-out' ? '超时' : status === 'cancelled' ? '已取消' : `退出码 ${exit.code ?? '未知'}`
    const result: VerificationResultRecord = {
      id: run.runId,
      projectId: run.projectId,
      cwd: run.cwd,
      threadId: run.threadId,
      turnId: run.turnId,
      stepId: run.stepId,
      name: run.name,
      command: run.command,
      startedAt: run.startedAt,
      finishedAt: Date.now(),
      exitCode: exit.code,
      timedOut: exit.timedOut,
      cancelled: exit.cancelled,
      status,
      summary,
      output: run.output.slice(-MAX_OUTPUT_KEPT),
      outputTruncated: run.outputTruncated || run.output.length > MAX_OUTPUT_KEPT,
      head: run.head,
      startStamp: run.startStamp,
      endStamp,
    }
    this.data.results.unshift(result)
    this.data.results = this.data.results.slice(0, MAX_RESULTS)
    this.save()
    if (run.turnId) this.checkpoints.attachVerificationForTurn(run.turnId, status === 'passed' ? 'passed' : status === 'cancelled' ? 'not-run' : 'failed', [run.runId])
    const view = this.resultView(result, !result.endStamp || !result.startStamp ? 'unknown' : result.startStamp !== result.endStamp ? 'stale' : 'current')
    this.emit({ type: 'finished', result: view })
    this.runs.delete(run.runId)
    if (run.groupId) this.emit({ type: 'step', groupId: run.groupId, stepId: run.stepId, name: run.name, status, detail: summary, runId: run.runId })
    const waiter = this.runWaiters.get(run.runId)
    this.runWaiters.delete(run.runId)
    if (waiter) waiter(exit)
    else {
      this.finishedRuns.set(run.runId, exit)
      if (this.finishedRuns.size > 50) this.finishedRuns.delete(this.finishedRuns.keys().next().value as string)
    }
  }

  private awaitRun(runId: string): Promise<RunExit> {
    const done = this.finishedRuns.get(runId)
    if (done) {
      this.finishedRuns.delete(runId)
      return Promise.resolve(done)
    }
    return new Promise((resolvePromise) => {
      this.runWaiters.set(runId, resolvePromise)
    })
  }

  async cancelVerification(runId: string): Promise<{ cancelled: boolean; reason?: string }> {
    if (!this.runs.has(runId)) return { cancelled: false, reason: '这个运行已经结束或不存在' }
    if (this.runs.get(runId)?.settling || this.cancelledRuns.has(runId)) return { cancelled: false, reason: '命令已结束或正在停止' }
    this.cancelledRuns.add(runId)
    await this.terminal.stop(runId)
    return { cancelled: true }
  }

  /** Number of turn/step keys currently held for deduplication; bounded, so it must never grow without limit. */
  verificationDedupeSize(): number {
    return this.firedTurns.size
  }

  /** Run the saved steps in order. The whole group is checked before the first start; each step re-checks revocation, timeout and cancel. */
  async runSavedSteps(input: { projectId: string; cwd: string; selectedIds?: string[]; commands: { id: string; command: string }[]; threadId?: string | null; automatic?: boolean; turnId?: string | null }): Promise<RunStepsOutcome> {
    const groupId = randomUUID()
    const config = this.verificationConfig(input.projectId)
    const automatic = input.automatic === true
    const selection = input.selectedIds === undefined ? null : new Set(input.selectedIds)
    const selected = selection ? config.steps.filter((step) => selection.has(step.id)) : config.steps
    const steps: RunStepsOutcome['steps'] = selected.map((step) => ({ stepId: step.id, name: step.name, status: 'not-run' }))
    const refuse = (reason: string): RunStepsOutcome => {
      // A refused automatic group leaves a record per step, so the stop can be seen afterwards.
      if (automatic) {
        for (const step of config.steps) this.recordRefused({ projectId: input.projectId, cwd: input.cwd, stepId: step.id, threadId: input.threadId ?? null, turnId: input.turnId ?? null }, step, reason)
      }
      return { ok: false, reason, groupId, steps }
    }
    if (!config.steps.length) return refuse('还没有已保存的步骤')
    if (selection && (automatic || !selected.length || selected.length !== input.selectedIds?.length))
      return refuse('验证选择无效或步骤已变化，请重新选择')
    if (automatic && (!config.enabled || !this.approvalCurrent(config))) {
      for (const step of steps) step.status = 'rejected'
      this.emitGroup(groupId, steps, '授权已失效，需要重新确认')
      return refuse('自动验证没有启用，或授权已失效：配置、目录或信任策略有变化，需要重新确认。整组都没有启动。')
    }
    const commands = Array.isArray(input.commands) ? input.commands : []
    if (selection && (commands.length !== config.steps.length || config.steps.some((step, index) => commands[index]?.id !== step.id)))
      return refuse('验证步骤或顺序已变化，请重新选择')
    const mismatch = config.steps.find((step) => commands.find((item) => item.id === step.id)?.command !== step.command)
    if (mismatch && !automatic) {
      for (const step of steps) if (step.stepId === mismatch.id) step.detail = '还没保存，没有按旧命令继续'
      return refuse(`「${mismatch.name}」还没保存，没有按旧命令继续。整组都没有启动。`)
    }
    let root: string
    try {
      root = this.authorizedRoot(input.projectId, input.cwd, config)
    } catch (error) {
      return refuse((error as StudioFailure).message ?? '目录不可用，整组都没有启动')
    }
    for (const step of selected) {
      const decision = decideVerificationRun({ command: step.command, preset: this.trustForProject(input.projectId), automatic, acknowledgedHighRisk: false, acknowledgedCommand: null })
      if (!decision.allowed) {
        for (const row of steps) if (row.stepId === step.id) row.detail = decision.reason
        return refuse(`「${step.name}」${decision.reason}。整组都没有启动。`)
      }
    }
    const approvedFingerprint = fingerprintSteps(config.steps, config.cwd ?? '', this.trustForProject(input.projectId))
    if (this.activeGroups.has(input.projectId)) return refuse('这个项目已有一组验证在运行，没有重复启动')
    this.activeGroups.set(input.projectId, groupId)
    try {
      for (let index = 0; index < selected.length; index += 1) {
        const step = selected[index]!
        const row = steps[index]!
        const live = this.data.verification.find((item) => item.projectId === input.projectId)
        // Re-checked before every step: the approved configuration, its authorisation and the target directory.
        if (!live || fingerprintSteps(live.steps, live.cwd ?? '', this.trustForProject(input.projectId)) !== approvedFingerprint || (automatic && (!live.enabled || !this.approvalCurrent(live)))) {
          row.status = 'not-run'
          row.detail = '配置或授权在运行期间有变化'
          this.emitGroup(groupId, steps, row.detail)
          return { ok: false, reason: `「${step.name}」之前配置或授权有变化，后面的步骤没有运行`, groupId, steps }
        }
        try {
          this.authorizedRoot(input.projectId, root, live)
        } catch (error) {
          row.status = 'not-run'
          row.detail = (error as StudioFailure).message ?? '目标目录在运行期间有变化'
          this.emitGroup(groupId, steps, row.detail)
          return { ok: false, reason: `「${step.name}」之前目标目录有变化，后面的步骤没有运行`, groupId, steps }
        }
        row.status = 'queued'
        this.emitGroup(groupId, steps)
        const outcome = await this.runVerification({ projectId: input.projectId, cwd: root, stepId: step.id, automatic, expectedCommand: step.command, threadId: input.threadId ?? null, turnId: input.turnId ?? null, groupId })
        if (!outcome.started || !outcome.runId) {
          row.status = 'rejected'
          row.detail = outcome.reason
          this.emitGroup(groupId, steps, outcome.reason)
          return { ok: false, reason: `「${step.name}」${outcome.reason ?? '没有启动'}，后面的步骤没有运行`, groupId, steps }
        }
        row.runId = outcome.runId
        row.status = 'running'
        this.emitGroup(groupId, steps)
        const exit = await this.awaitRun(outcome.runId)
        row.status = exit.timedOut ? 'timed-out' : exit.cancelled ? 'cancelled' : exit.code === 0 ? 'passed' : 'failed'
        row.exitCode = exit.code
        row.detail = row.status === 'passed' ? '通过' : row.status === 'timed-out' ? '超时' : row.status === 'cancelled' ? '已取消' : `退出码 ${exit.code ?? '未知'}`
        this.emitGroup(groupId, steps, row.detail)
        if (row.status !== 'passed') {
          return { ok: false, reason: `「${step.name}」${row.detail}，后面的步骤没有运行`, groupId, steps, ...(exit.code !== null ? { exitCode: exit.code } : {}) }
        }
      }
      return { ok: true, groupId, steps }
    } finally {
      if (this.activeGroups.get(input.projectId) === groupId) this.activeGroups.delete(input.projectId)
    }
  }

  private emitGroup(groupId: string, steps: RunStepsOutcome['steps'], detail = ''): void {
    for (const step of steps) this.emit({ type: 'step', groupId, stepId: step.stepId, name: step.name, status: step.status, detail: step.detail ?? detail, ...(step.runId ? { runId: step.runId } : {}) })
  }

  /**
   * Scheduled by the main process at the end of every real turn with the turn's authoritative outcome.
   * The turn is recorded as handled whatever the outcome, so a stop, a failure, a lost process, a
   * replayed end event or a later call for the same turn can never start anything.
   */
  async runAutomaticTurn(input: { projectId: string; cwd: string; threadId?: string | null; turnId: string; outcome: TurnOutcome }): Promise<{ started: boolean; reason?: string; groupId?: string; steps?: RunStepsOutcome['steps'] }> {
    const turnKey = `${input.projectId}:${input.turnId}:*`
    if (this.firedTurns.has(turnKey)) return { started: false, reason: '这个回合已经处理过，不补跑' }
    this.firedTurns.add(turnKey)
    if (this.firedTurns.size > MAX_FIRED_TURNS) this.firedTurns.delete(this.firedTurns.values().next().value as string)
    if (input.outcome !== 'success') return { started: false, reason: `回合没有成功结束（${TURN_OUTCOME_LABELS[input.outcome]}），不运行自动验证` }
    const config = this.verificationConfig(input.projectId)
    if (!config.enabled) return { started: false, reason: '自动验证没有启用' }
    const outcome = await this.runSavedSteps({ projectId: input.projectId, cwd: input.cwd, commands: config.steps.map((step) => ({ id: step.id, command: step.command })), threadId: input.threadId ?? null, automatic: true, turnId: input.turnId })
    return { started: outcome.ok || outcome.steps.some((step) => step.runId !== undefined), reason: outcome.ok ? undefined : outcome.reason, groupId: outcome.groupId, steps: outcome.steps }
  }

  private async verifyAfterAdopt(projectId: string, cwd: string, comparisonId: string): Promise<{ state: 'started' | 'pending-authorization' | 'not-configured'; runIds: string[] }> {
    const config = this.verificationConfig(projectId)
    if (!config.steps.length) return { state: 'not-configured', runIds: [] }
    if (!this.approvalCurrent(config)) return { state: 'pending-authorization', runIds: [] }
    const outcome = this.runSavedSteps({ projectId, cwd, commands: config.steps.map((step) => ({ id: step.id, command: step.command })) })
    let runIds: string[] = []
    // The run ids only exist once the processes have started; the record is completed when they do.
    void outcome.then(
      (result) => {
        runIds = result.steps.flatMap((step) => (step.runId ? [step.runId] : []))
        const record = this.data.comparisons.find((item) => item.id === comparisonId)
        if (!record || record.adopted === null || record.phase !== 'adopted') return
        record.verificationRunIds = runIds
        this.save()
        if (runIds.length) this.comparisons.markPhase(comparisonId, 'adopted', `采用后已在目标目录重新验证（${runIds.length} 步）`)
      },
      () => undefined,
    )
    return { state: 'started', runIds }
  }

  // ── memory ───────────────────────────────────────────────────────────────

  private memoryView(record: ProjectMemory): MemoryView {
    return {
      id: record.id,
      projectId: record.projectId,
      kind: record.kind,
      body: record.body,
      enabled: record.enabled && !record.candidate,
      candidate: record.candidate === true,
      source: record.source,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  private memoryUpdateView(record: ProjectMemory): MemoryUpdateView {
    return {
      record: this.memoryView(record),
      enabledIds: this.data.memories.filter((item) => item.projectId === record.projectId && item.enabled && !item.candidate).map((item) => item.id),
      skippedTooLong: 0,
    }
  }

  listMemories(projectId: string): ProjectMemory[] {
    return this.data.memories.filter((item) => item.projectId === projectId)
  }

  memoriesView(projectId: string): { records: MemoryView[]; enabledIds: string[] } {
    const records = this.listMemories(projectId)
    return { records: records.map((item) => this.memoryView(item)), enabledIds: records.filter((item) => item.enabled && !item.candidate).map((item) => item.id) }
  }

  /** When the host wires project registration, an unknown project is refused before any write. */
  private requireKnownProject(projectId: string, message: string): void {
    if (typeof projectId !== 'string' || !projectId.trim()) throw studioFailure('not-found', message, projectId)
    if (!this.options.projectRoots) return
    const roots = this.options.projectRoots(projectId)
    if (!Array.isArray(roots) || roots.length === 0) throw studioFailure('not-found', message, projectId)
  }

  addMemory(input: { projectId: string; kind: MemoryKind; body: string; source?: string; candidate?: boolean }): MemoryView {
    this.requireKnownProject(input.projectId, '项目不存在，没有保存这条记忆')
    if (!isMemoryKind(input.kind)) throw studioFailure('invalid-input', '记忆类型无效，没有保存')
    if (typeof input.body !== 'string') throw studioFailure('invalid-input', '记忆正文必须是文字，没有保存')
    // The same rules as for an edit, reported the same way (never a bare internal error).
    validateMemory(input.body)
    // The source is shown and stored like the body: a credential shape is refused there too.
    const source = typeof input.source === 'string' && input.source.trim() ? input.source.trim() : '手动'
    if (memoryHasSecret(source)) throw studioFailure('invalid-input', '来源像是密钥或凭证，没有保存')
    const record = normalizeMemoryDraft({ ...input, source })
    if (input.candidate && this.data.memories.some((item) => item.projectId === record.projectId && memoryKey(item.body) === memoryKey(record.body))) {
      throw studioFailure('conflict', '已有相同的记忆或候选，没有重复保存')
    }
    this.data.memories.unshift(record)
    this.save()
    return this.memoryView(record)
  }

  /** `patch.projectId` is the project the request is made for; a memory of another project is never touched. */
  updateMemory(id: string, patch: { projectId: string; body?: string; enabled?: boolean; kind?: MemoryKind }): MemoryUpdateView {
    const record = this.data.memories.find((item) => item.id === id)
    if (!record) throw studioFailure('not-found', '记忆不存在', id)
    // Ownership first: a request carrying another id (even an empty one) for this record is forbidden.
    if (patch.projectId !== record.projectId) throw studioFailure('forbidden', '这条记忆不属于当前项目', id)
    this.requireKnownProject(patch.projectId, '项目不存在，没有修改这条记忆')
    if (patch.body !== undefined && typeof patch.body !== 'string') throw studioFailure('invalid-input', '记忆正文必须是文字', id)
    const nextKind = patch.kind ?? record.kind
    if (!isMemoryKind(nextKind)) throw studioFailure('invalid-input', '记忆类型无效', id)
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw studioFailure('invalid-input', '启用状态无效', id)
    // Validated before anything is changed: a refused edit leaves the record exactly as it was.
    const body = patch.body !== undefined ? validateMemory(patch.body) : record.body
    record.body = body
    record.kind = nextKind
    if (patch.enabled !== undefined) {
      record.enabled = patch.enabled
      if (patch.enabled) delete record.candidate
    }
    record.updatedAt = Date.now()
    this.save()
    return this.memoryUpdateView(record)
  }

  deleteMemory(id: string, projectId: string): void {
    const record = this.data.memories.find((item) => item.id === id)
    if (!record) throw studioFailure('not-found', '记忆不存在', id)
    // Ownership first: a wrong or empty project id for an existing record is forbidden, not "missing".
    if (projectId !== record.projectId) throw studioFailure('forbidden', '这条记忆不属于当前项目', id)
    this.requireKnownProject(projectId, '项目不存在，没有删除这条记忆')
    this.data.memories = this.data.memories.filter((item) => item.id !== id)
    this.save()
  }

  clearMemories(projectId: string): { removed: number } {
    this.requireKnownProject(projectId, '项目不存在，没有清理记忆')
    const before = this.data.memories.length
    this.data.memories = this.data.memories.filter((item) => item.projectId !== projectId)
    this.save()
    return { removed: before - this.data.memories.length }
  }

  /** Turn text the user selected into *candidates*. Nothing becomes an active memory here. */
  suggestMemoryCandidates(input: { projectId: string; texts: string[]; source: string }): { added: MemoryView[]; skippedTooLong: number; duplicates: number } {
    this.requireKnownProject(input.projectId, '项目不存在，没有提取候选')
    const existing = new Set(this.listMemories(input.projectId).map((item) => memoryKey(item.body)))
    const added: MemoryView[] = []
    let skippedTooLong = 0
    let duplicates = 0
    for (const text of input.texts) {
      if (typeof text !== 'string' || !text.trim()) continue
      if (memoryHasSecret(text)) throw studioFailure('invalid-input', '选中的内容像是密钥或凭证，没有提取', input.projectId)
      const extracted = extractMemoryCandidates(text)
      skippedTooLong += extracted.skippedTooLong
      for (const body of extracted.items) {
        const key = memoryKey(body)
        if (existing.has(key)) {
          duplicates += 1
          continue
        }
        existing.add(key)
        added.push(this.addMemory({ projectId: input.projectId, kind: 'convention', body, source: input.source, candidate: true }))
      }
    }
    return { added, skippedTooLong, duplicates }
  }

  // ── templates ────────────────────────────────────────────────────────────

  templateBody(id: string): string | null {
    return this.data.templateBodies[id] ?? null
  }

  saveTemplateBody(id: string, body: string): string {
    if (typeof id !== 'string' || !id.trim()) throw studioFailure('invalid-input', '缺少模板编号')
    const text = String(body ?? '').replace(/\r\n/g, '\n')
    if (!text.trim()) throw studioFailure('invalid-input', '模板正文不能为空')
    if (text.length > 8_000) throw studioFailure('invalid-input', `模板正文不能超过 8000 字（现在 ${text.length} 字），没有截短也没有保存`)
    this.data.templateBodies[id] = text
    this.save()
    return text
  }

  resetTemplateBody(id: string): void {
    delete this.data.templateBodies[id]
    if (this.data.templateVariables) delete this.data.templateVariables[id]
    this.save()
  }

  templateVariables(id: string): Record<string, string> {
    return { ...(this.data.templateVariables?.[id] ?? {}) }
  }

  saveTemplateVariables(id: string, values: Record<string, unknown>): Record<string, string> {
    if (typeof id !== 'string' || !id.trim()) throw studioFailure('invalid-input', '缺少模板编号')
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw studioFailure('invalid-input', '模板变量必须是键值对')
    const clean: Record<string, string> = {}
    for (const [name, value] of Object.entries(values)) {
      if (typeof value !== 'string') throw studioFailure('invalid-input', `变量「${name}」的值必须是文字`)
      if (value.length > 4_000) throw studioFailure('invalid-input', `变量「${name}」超过 4000 字，没有截短也没有保存`)
      if (value.trim()) clean[name] = value
    }
    this.data.templateVariables = { ...(this.data.templateVariables ?? {}), [id]: clean }
    this.save()
    return { ...clean }
  }

  // ── checkpoints ──────────────────────────────────────────────────────────

  checkpointPolicy(projectId: string): RetentionPolicyView {
    return this.checkpoints.policy(projectId)
  }

  setCheckpointSource(projectId: string, keep: boolean): RetentionPolicyView {
    if (typeof projectId !== 'string' || !projectId.trim()) throw studioFailure('invalid-input', '缺少项目')
    this.data.keepCheckpointSource[projectId] = keep === true
    this.save()
    return this.checkpointPolicy(projectId)
  }

  async captureCheckpoint(input: { projectId: string; cwd: string; threadId?: string | null }): Promise<CheckpointCaptureOutcome> {
    // The directory must belong to the project before a single byte of it is copied.
    let root: string
    try {
      root = this.ownedProjectRoot(input.projectId, input.cwd)
    } catch (error) {
      return { ok: false, reason: (error as StudioFailure).message, policy: this.checkpointPolicy(input.projectId) }
    }
    const outcome = await this.checkpoints.captureManual({ ...input, cwd: root })
    return outcome.ok
      ? { ok: true, id: outcome.id, stats: outcome.stats, policy: this.checkpointPolicy(input.projectId), list: this.checkpoints.list(input.projectId) }
      : { ok: false, reason: outcome.reason, policy: this.checkpointPolicy(input.projectId) }
  }

  async beginTurnCheckpoint(input: { projectId: string; cwd: string; threadId?: string | null; turnId?: string | null }): Promise<{ ok: false; reason: string; retention: boolean } | { ok: true; id: string; stats: CheckpointManifest['stats'] }> {
    try {
      this.ownedProjectRoot(input.projectId, input.cwd)
    } catch (error) {
      return { ok: false, reason: (error as StudioFailure).message, retention: this.data.keepCheckpointSource[input.projectId] === true }
    }
    return this.checkpoints.beginTurn(input)
  }

  /** Written into the open checkpoint when the main process hands the prompt to the engine. */
  markPromptSent(turnId: string, at: number): void {
    this.checkpoints.markPromptSent(turnId, at)
  }

  async finishOpenTurn(turnId: string) {
    return this.checkpoints.finishOpenTurn(turnId)
  }

  forgetOpenTurn(turnId: string): void {
    this.checkpoints.forgetOpenTurn(turnId)
  }

  async finishTurnCheckpoint(id: string) {
    return this.checkpoints.finish(id)
  }

  listCheckpoints(projectId: string): CheckpointListView[] {
    return this.checkpoints.list(projectId)
  }

  checkpointDetail(id: string, projectId: string): CheckpointDetailView {
    return this.checkpoints.detailView(id, projectId)
  }

  checkpointEntryPreview(id: string, projectId: string, path: string): RestoreTextPreview {
    return this.checkpoints.previewText(id, projectId, path)
  }

  pruneTurnCheckpoints(projectId: string, keep?: number) {
    const safeKeep = keep === undefined ? undefined : Math.max(1, Math.min(200, Math.floor(Number(keep) || 30)))
    return this.checkpoints.prune(projectId, safeKeep)
  }

  clearCheckpoints(projectId: string, scope: 'turn' | 'manual' | 'all') {
    if (scope !== 'turn' && scope !== 'manual' && scope !== 'all') throw studioFailure('invalid-input', '清理范围无效')
    return this.checkpoints.clear(projectId, scope)
  }

  markCheckpointReview(id: string, projectId: string, review: 'unreviewed' | 'reviewing' | 'reviewed'): void {
    if (review !== 'unreviewed' && review !== 'reviewing' && review !== 'reviewed') throw studioFailure('invalid-input', '审阅状态无效')
    this.checkpoints.markReview(id, projectId, review)
  }

  previewRestore(input: { projectId: string; id: string; selected: string[]; confirmDeletes?: string[]; unsavedPaths?: string[] }): Promise<RestorePreview> {
    return this.checkpoints.preview(input)
  }

  restoreCheckpoint(input: { projectId: string; id: string; selected: string[]; token: string; confirmDeletes: string[]; unsavedPaths?: string[] }): Promise<RestoreOutcome> {
    return this.checkpoints.restore(input)
  }

  undoRestore(input: { projectId: string; id: string; opId?: string | null }): Promise<RestoreOutcome> {
    return this.checkpoints.undo(input)
  }

  pendingOps(projectId: string): PendingOpView[] {
    return [...this.checkpoints.pendingOps(projectId), ...this.comparisons.pendingOps(projectId)]
  }

  /** Finish an interrupted restore, adoption or undo: roll every unfinished step back, or keep what was applied. */
  async recoverOp(input: { projectId: string; opId: string; action: 'rollback' | 'keep' }): Promise<RestoreOutcome> {
    for (const op of this.checkpoints.pendingOps(input.projectId)) {
      if (op.opId === input.opId) return this.checkpoints.recover(input)
    }
    const result = await this.comparisons.recoverOp(input)
    return {
      ok: result.ok,
      opId: result.opId,
      results: result.results,
      reason: result.ok ? undefined : result.reason,
      needsRecovery: result.ok ? false : result.needsRecovery,
      report: result.report,
      backupDir: result.journalFile ? dirname(result.journalFile) : null,
    }
  }

  // ── comparisons ──────────────────────────────────────────────────────────

  listComparisons(projectId: string): CompareRecord[] {
    return this.data.comparisons.filter((item) => item.projectId === projectId)
  }

  previewComparison(input: { projectId: string; cwd: string; task: string; engines: [string, string] }): Promise<ComparePreviewView> {
    this.ownedProjectRoot(input.projectId, input.cwd)
    this.requireEngines(input.engines)
    return this.comparisons.preview({ ...input, configStamp: this.verificationStamp(input.projectId, input.cwd) })
  }

  startComparison(input: { projectId: string; cwd: string; task: string; engines: [string, string]; baseline: string; previewToken?: string | null }): Promise<CompareRecord> {
    const root = this.ownedProjectRoot(input.projectId, input.cwd)
    this.requireEngines(input.engines)
    return this.comparisons.start({ ...input, cwd: root, configStamp: this.verificationStamp(input.projectId, root) })
  }

  /** Both engines must be ready now, whatever the renderer says; checked before any worktree or branch exists. */
  private requireEngines(engines: unknown): void {
    const pair = Array.isArray(engines) ? engines : []
    for (const engine of pair) {
      if (typeof engine !== 'string' || (this.options.engineReady && !this.options.engineReady(engine))) {
        throw studioFailure('failed', `${String(engine)} 还没就绪，没有创建工作树或会话`, engine)
      }
    }
  }

  /** Fingerprint of the project's enabled verification steps, or null: bound into the comparison token. */
  private verificationStamp(projectId: string, cwd: string): string | null {
    const config = this.verificationConfig(projectId)
    if (!config.enabled || !config.steps.length) return null
    try {
      return fingerprintSteps(config.steps, this.authorizedRoot(projectId, cwd, config), this.trustForProject(projectId))
    } catch {
      // Not authorised for this directory: nothing to bind, the lanes simply get no verification steps.
      return null
    }
  }

  /** The directory must be the project path itself or one of its registered directories; anything else is refused before any resource is created. */
  private ownedProjectRoot(projectId: string, cwd: string): string {
    if (typeof projectId !== 'string' || !projectId || typeof cwd !== 'string' || !cwd) throw studioFailure('invalid-input', '缺少项目或目录')
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw studioFailure('invalid-input', '目录不存在或不是目录', cwd)
    const target = realpathSync(resolve(cwd))
    const roots = this.options.projectRoots ? this.options.projectRoots(projectId) : [target]
    if (roots.length === 0) throw studioFailure('not-found', '项目不存在，没有执行这个操作', projectId)
    if (!roots.some((item) => existsSync(item) && samePath(item, target))) throw studioFailure('forbidden', '目录不属于这个项目已登记的目录，没有执行这个操作', cwd)
    return target
  }

  attachComparisonThread(comparisonId: string, engine: string, threadId: string): CompareRecord {
    if (this.options.threadBelongsTo && !this.options.threadBelongsTo(threadId, this.comparisonOwner(comparisonId))) {
      throw studioFailure('forbidden', '会话不属于这条对比所在的项目', threadId)
    }
    return this.comparisons.attachThread(comparisonId, engine, threadId)
  }

  private comparisonOwner(comparisonId: string): string {
    return this.data.comparisons.find((item) => item.id === comparisonId)?.projectId ?? ''
  }

  markComparisonPhase(comparisonId: string, phase: ComparePhase, note: string | null = null): CompareRecord {
    return this.comparisons.markPhase(comparisonId, phase, note)
  }

  planAdoption(input: { projectId: string; comparisonId: string; engine: string; confirmDeletes?: string[]; unsavedPaths?: string[]; selectedPaths?: string[] }): Promise<AdoptPreview> {
    return this.comparisons.planAdoption(input)
  }

  async adoptComparison(input: { projectId: string; comparisonId: string; engine: string; token: string; confirmDeletes: string[]; unsavedPaths?: string[]; selectedPaths?: string[] }): Promise<AdoptOutcome> {
    return this.comparisons.adopt(input)
  }

  compareLanes(comparisonId: string): Promise<CompareLanesView> {
    return this.comparisons.lanes(comparisonId)
  }

  cleanupPreview(comparisonId: string): Promise<CleanupPreview> {
    return this.comparisons.cleanupPreview(comparisonId)
  }

  cleanupComparison(comparisonId: string, input: { token: string }): Promise<CleanupOutcome> {
    return this.comparisons.cleanup(comparisonId, input)
  }
}

function validateMemory(body: string): string {
  try {
    return validateMemoryBody(body)
  } catch (error) {
    throw studioFailure('invalid-input', error instanceof Error ? error.message : '记忆正文无效，没有保存')
  }
}
