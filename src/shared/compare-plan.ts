import type { StudioFaultCode } from './studio-contract'

export type ComparePhase = 'created' | 'preparing' | 'prepared' | 'running' | 'adopted' | 'cleaned' | 'failed'

export interface CompareLane {
  engine: string
  path: string
  branch: string
  threadId: string | null
}

export interface CompareRecord {
  formatVersion: 2
  id: string
  projectId: string
  cwd: string
  task: string
  /** Full commit id both lanes start from. Never a branch name or a moving reference. */
  baseline: string
  dirtyPaths: string[]
  engines: [string, string]
  worktrees: CompareLane[]
  adopted: string | null
  adoptedAt: number | null
  adoptedOpId: string | null
  verification: 'started' | 'pending-authorization' | 'not-configured' | null
  verificationRunIds: string[]
  /** Progress is persisted after every step so a restart can continue safely. */
  phase: ComparePhase
  phaseNote: string | null
  createdAt: number
}

export interface ComparePlanDraft {
  task: string
  engines: [string, string] | []
  baseline: string | null
  dirtyPaths: string[]
}

export function reviewCompareStart(input: ComparePlanDraft): { ok: true } | { ok: false; reason: string } {
  if (!input.task.trim()) return { ok: false, reason: '先写下要对比的任务' }
  if (input.engines.length !== 2 || input.engines[0] === input.engines[1]) {
    return { ok: false, reason: '需要两个不同的引擎' }
  }
  if (!input.baseline) return { ok: false, reason: '需要一个共同的提交作为基线' }
  return { ok: true }
}

export function describeDirtyBaseline(paths: readonly string[]): string {
  if (!paths.length) return '工作区与基线提交一致，两个方案都会从这次提交开始。'
  return `有 ${paths.length} 个未提交路径不会进入方案：${paths.slice(0, 8).join('、')}${paths.length > 8 ? '…' : ''}。继续将只使用这个提交，不会自动暂存或清空原目录。`
}

/**
 * Read a stored record written by any round-4 or earlier version. Records without a pinned full
 * commit id (round 3 stored `HEAD` or a short id) stay readable but are never adoptable.
 */
export function normalizeCompareRecord(raw: Record<string, unknown>): CompareRecord {
  const lanes = Array.isArray(raw.worktrees) ? raw.worktrees as Record<string, unknown>[] : []
  const baseline = typeof raw.baseline === 'string' ? raw.baseline : ''
  const pinned = /^[0-9a-f]{40}$/.test(baseline)
  return {
    formatVersion: 2,
    id: String(raw.id ?? ''),
    projectId: String(raw.projectId ?? ''),
    cwd: String(raw.cwd ?? ''),
    task: String(raw.task ?? ''),
    baseline,
    dirtyPaths: Array.isArray(raw.dirtyPaths) ? raw.dirtyPaths.map(String) : [],
    engines: [String((raw.engines as unknown[] | undefined)?.[0] ?? ''), String((raw.engines as unknown[] | undefined)?.[1] ?? '')],
    worktrees: lanes.map((lane) => ({
      engine: String(lane.engine ?? ''),
      path: String(lane.path ?? ''),
      branch: String(lane.branch ?? ''),
      threadId: typeof lane.threadId === 'string' ? lane.threadId : null,
    })),
    adopted: typeof raw.adopted === 'string' ? raw.adopted : null,
    adoptedAt: typeof raw.adoptedAt === 'number' ? raw.adoptedAt : null,
    adoptedOpId: typeof raw.adoptedOpId === 'string' ? raw.adoptedOpId : null,
    verification: raw.verification === 'started' || raw.verification === 'pending-authorization' || raw.verification === 'not-configured' ? raw.verification : null,
    verificationRunIds: Array.isArray(raw.verificationRunIds) ? raw.verificationRunIds.map(String) : [],
    phase: isPhase(raw.phase) ? raw.phase : (raw.adopted ? 'adopted' : 'created'),
    phaseNote: typeof raw.phaseNote === 'string' ? raw.phaseNote : null,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    ...(!pinned ? { phaseNote: '基线不是完整的提交 ID（旧版记录），只能查看，不能采用' } : {}),
  }
}

function isPhase(value: unknown): value is ComparePhase {
  return value === 'created' || value === 'preparing' || value === 'prepared' || value === 'running' || value === 'adopted' || value === 'cleaned' || value === 'failed'
}

/** Why a stored comparison cannot be adopted, or null when it can. */
export function comparisonAdoptBlocker(record: Pick<CompareRecord, 'baseline' | 'worktrees'>): { code: StudioFaultCode; message: string } | null {
  if (!/^[0-9a-f]{40}$/.test(record.baseline)) {
    return { code: 'unsupported', message: '这条对比的基线不是固定的完整提交 ID（旧版记录），只能查看，不能采用' }
  }
  if (!record.worktrees.some((lane) => lane.path)) {
    return { code: 'not-found', message: '这条对比还没有建成工作树，没有可采用的方案' }
  }
  return null
}
