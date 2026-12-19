/**
 * Shared request and result types of every Studio IPC route (verification, checkpoints,
 * comparisons, memory, templates). The main process returns these shapes, the preload forwards
 * them and the components switch on the discriminators — nothing is `unknown` or cast.
 */
import type { FileVersion } from './checkpoint-plan'

export type StudioFaultCode =
  | 'invalid-input'
  | 'not-found'
  | 'forbidden'
  | 'conflict'
  | 'stale'
  | 'unsupported'
  | 'busy'
  | 'io'
  | 'failed'

export interface StudioFailure {
  code: StudioFaultCode
  message: string
  /** The step, path or record the failure is about, when there is exactly one. */
  subject?: string
}

export function studioFailure(code: StudioFaultCode, message: string, subject?: string): StudioFailure {
  return subject === undefined ? { code, message } : { code, message, subject }
}

export function isStudioFailure(value: unknown): value is StudioFailure {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<StudioFailure>
  return typeof candidate.code === 'string' && typeof candidate.message === 'string' && candidate.message.length > 0
}

// ── Verification ────────────────────────────────────────────────────────────

export interface VerificationStepView {
  id: string
  name: string
  command: string
}

export interface VerificationConfigView {
  projectId: string
  enabled: boolean
  steps: VerificationStepView[]
  approvedFingerprint: string | null
  /** True when the saved steps differ from the approved ones; automatic runs then wait for a new confirmation. */
  approvalCurrent: boolean
  /** Why the approval is not current, in the user's words; null while it is current. */
  approvalNote: string | null
  cwd: string | null
  preset: string | null
}

export type VerificationRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'timed-out' | 'cancelled' | 'rejected' | 'not-run'

export interface VerificationResultView {
  id: string
  projectId: string
  cwd: string
  threadId: string | null
  turnId: string | null
  stepId: string | null
  name: string
  command: string
  status: VerificationRunStatus
  summary: string
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  startedAt: number
  finishedAt: number
  durationMs: number
  /** 'current' | 'stale' | 'unknown' — the workspace stamp could not be computed for 'unknown'. */
  freshness: 'current' | 'stale' | 'unknown'
  head: string | null
  outputTruncated: boolean
  /** Tail of the output for the list; the full bounded output is in `output`. */
  output: string
}

export interface VerificationRunningView {
  runId: string
  stepId: string
  name: string
  command: string
  startedAt: number
}

export interface VerificationSnapshot {
  config: VerificationConfigView
  results: VerificationResultView[]
  running: VerificationRunningView[]
  note: string
}

export type VerificationEvent =
  | { type: 'started'; runId: string; projectId: string; stepId: string; name: string; command: string; cwd: string; startedAt: number }
  | { type: 'output'; runId: string; text: string; stream: 'stdout' | 'stderr' | 'system' }
  | { type: 'finished'; result: VerificationResultView }
  | { type: 'step'; groupId: string; stepId: string; name: string; status: VerificationRunStatus; detail: string; runId?: string }
  | { type: 'config'; projectId: string }

export interface RunVerificationOutcome {
  started: boolean
  reason?: string
  runId?: string
}

export interface RunStepsOutcome {
  ok: boolean
  reason?: string
  groupId: string
  steps: Array<{ stepId: string; name: string; status: VerificationRunStatus; runId?: string; exitCode?: number | null; detail?: string }>
}

// ── Checkpoints ────────────────────────────────────────────────────────────

export interface CheckpointListView {
  id: string
  baseline: 'worktree' | 'manual' | 'legacy'
  state: 'open' | 'closed'
  createdAt: number
  endedAt: number | null
  /** When the before-bytes were complete on disk; the prompt was released only after this. */
  baselineReadyAt: number | null
  /** When the main process released the prompt of the turn. */
  promptSentAt: number | null
  /** True when the app was restarted while the turn was open. */
  interrupted: boolean
  threadId: string | null
  turnId: string | null
  cwd: string
  fileCount: number
  /** Number of listed paths that carry a skip reason. */
  skippedCount: number
  /** True when every listed path has a trusted before state. */
  restorable: boolean
  reason: string | null
  pendingOps: number
}

export interface RestoreEntryView {
  path: string
  oldPath?: string | null
  kind: string
  action: 'restore' | 'delete' | 'none' | 'blocked'
  reason?: string
  before: FileVersion
  after: FileVersion
  current: FileVersion
}

export interface RestorePreview {
  id: string
  projectId: string
  cwd: string
  baseline: 'worktree' | 'manual' | 'legacy'
  createdAt: number
  endedAt: number | null
  threadId: string | null
  turnId: string | null
  token: string
  entries: RestoreEntryView[]
  counts: { restore: number; delete: number; none: number; blocked: number }
  /** Paths whose restore removes the file; each needs an explicit confirmation. */
  deletes: string[]
  /** Set when another session is running in the same directory or the record cannot be written back. */
  readOnlyReason: string | null
}

export type WriteStepStatus = 'done' | 'rolled-back' | 'rollback-failed' | 'not-run' | 'failed'

export interface WriteStepOutcome {
  path: string
  action: 'write' | 'delete'
  status: WriteStepStatus
  detail?: string
}

export interface RestoreOutcome {
  ok: boolean
  opId: string | null
  results: WriteStepOutcome[]
  reason?: string
  needsRecovery: boolean
  /** Human readable list of what succeeded, was rolled back, could not be rolled back and was not run. */
  report: string[]
  backupDir: string | null
}

export interface PendingOpStepView {
  path: string
  action: 'write' | 'delete'
  status: 'pending' | 'applying' | 'done' | 'rolled-back' | 'rollback-failed' | 'not-run' | 'failed'
}

export interface PendingOpView {
  opId: string
  kind: 'restore' | 'adopt' | 'undo'
  status: 'prepared' | 'applying' | 'done' | 'rolled-back' | 'needs-recovery' | 'failed' | 'kept' | 'undone'
  createdAt: number
  updatedAt: number
  root: string
  checkpointId: string | null
  comparisonId: string | null
  undone: boolean
  steps: PendingOpStepView[]
}

export interface RetentionPolicyView {
  keepSource: boolean
  root: string
  location: string
  maxBytesPerFile: number
  maxBytesPerCheckpoint: number
  keepTurns: number
  checkpoints: number
  bytesOnDisk: number
}

// ── Comparisons ────────────────────────────────────────────────────────────

export type ComparePhase = 'created' | 'preparing' | 'prepared' | 'running' | 'adopted' | 'cleaned' | 'failed'

export interface ComparePreviewView {
  baseline: string
  branch: string | null
  cwd: string
  dirtyPaths: string[]
  task: string
  engines: [string, string]
  token: string
  laneDirs: string[]
}

export type AdoptKind = 'add' | 'modify' | 'delete' | 'rename'

export interface AdoptEntryView {
  path: string
  oldPath: string | null
  kind: AdoptKind
  action: 'write' | 'delete' | 'rename' | 'none' | 'blocked'
  reason?: string
  /** State of the file in the main directory now. */
  target: FileVersion
  /** State of the file at the common baseline commit; null when it did not exist there. */
  base: FileVersion | null
  /** State of the file in the lane worktree now. */
  source: FileVersion | null
  added: number | null
  removed: number | null
  binary: boolean
}

export interface AdoptPreview {
  comparisonId: string
  engine: string
  baseline: string
  cwd: string
  lanePath: string
  token: string
  entries: AdoptEntryView[]
  counts: { write: number; delete: number; rename: number; none: number; blocked: number }
  deletes: string[]
  /** Paths the user selected for adoption (null: everything in the plan). Bound into the token. */
  selectedPaths: string[] | null
  empty: boolean
  readOnlyReason: string | null
}

export interface AdoptOutcome {
  ok: boolean
  adopted: boolean
  opId: string | null
  results: WriteStepOutcome[]
  reason?: string
  needsRecovery: boolean
  report: string[]
  verification: 'started' | 'pending-authorization' | 'not-configured'
  verificationRunIds: string[]
}

export interface CompareLaneChangeView {
  path: string
  oldPath: string | null
  kind: AdoptKind
  untracked: boolean
  staged: boolean
  added: number | null
  removed: number | null
  binary: boolean
}

export interface CompareLaneView {
  engine: string
  path: string
  branch: string
  threadId: string | null
  built: boolean
  status: 'idle' | 'starting' | 'streaming' | 'compacting' | 'waiting_ui' | 'error' | 'disconnected' | 'missing'
  pendingCount: number
  changes: CompareLaneChangeView[]
  patch: string
  patchTruncated: boolean
  patchBytes: number
  head: string | null
  note: string | null
}

export interface CompareLanesView {
  id: string
  task: string
  baseline: string
  cwd: string
  adopted: string | null
  adoptedAt: number | null
  phase: ComparePhase
  verification: string | null
  lanes: CompareLaneView[]
}

export interface CleanupPreview {
  comparisonId: string
  token: string
  items: Array<{
    engine: string
    path: string
    branch: string
    exists: boolean
    hasUncommitted: boolean
    running: boolean
    owned: boolean
    /** The directory is there but git no longer knows it: the remainder of an interrupted removal. */
    halfRemoved: boolean
    /** True when the branch has commits that were not adopted; it is kept, only the directory goes. */
    keepsBranch: boolean
    /** What cleanup will do to this lane, in words. */
    impact: string
    reason: string | null
  }>
  blocked: number
}

export interface CleanupOutcome {
  ok: boolean
  removed: string[]
  branches: string[]
  reason?: string
}

// ── Memory ─────────────────────────────────────────────────────────────────

export interface MemoryView {
  id: string
  projectId: string
  kind: string
  body: string
  enabled: boolean
  candidate: boolean
  source: string | null
  createdAt: number
  updatedAt: number
}

export interface MemoryUpdateView {
  record: MemoryView
  /** Ids of the records that are enabled now, in stored order. */
  enabledIds: string[]
  skippedTooLong: number
}

// ── Detail and transport ───────────────────────────────────────────────────

/** Everything the history panel shows for one checkpoint; the file records are the same ones restore uses. */
export interface CheckpointDetailView {
  id: string
  projectId: string
  cwd: string
  threadId: string | null
  turnId: string | null
  head: string | null
  branch: string | null
  createdAt: number
  endedAt: number | null
  baselineReadyAt: number | null
  promptSentAt: number | null
  interrupted: boolean
  baseline: 'worktree' | 'manual' | 'legacy'
  review: 'unreviewed' | 'reviewing' | 'reviewed'
  verification: 'not-run' | 'passed' | 'failed' | 'pending'
  verificationRunIds: string[]
  notRecoverableReason: string | null
  files: import('./checkpoint-plan').CheckpointFileRecord[]
  pendingOps: PendingOpView[]
}

/** Limits of the text shown in a diff; the stored objects are never cut. */
export const RESTORE_PREVIEW_MAX_CHARS = 350_000
export const RESTORE_PREVIEW_MAX_LINES = 4_000

export interface RestoreTextPreview {
  path: string
  /** Display-only text (bounded); null when the side is missing, unreadable or binary. */
  before: string | null
  after: string | null
  current: string | null
  binary: boolean
  truncated: boolean
}

export type CheckpointCaptureOutcome =
  | { ok: true; id: string; stats: { total: number; captured: number; skipped: number; bytes: number }; policy: RetentionPolicyView; list: CheckpointListView[] }
  | { ok: false; reason: string; policy: RetentionPolicyView }

/** Wire shape of every Studio IPC call; the preload unwraps it and throws the failure in the renderer. */
export type StudioReply<T> = { ok: true; value: T } | { ok: false; failure: StudioFailure }
