import type { ExtensionUiRequest, ThreadEntry, ThreadRunStatus, TimelineItem } from './types'

export type TaskCenterKind = 'waiting' | 'running' | 'interrupted' | 'completed'

export interface TaskCenterItem {
  threadId: string
  projectId: string
  projectName: string
  title: string
  harness: ThreadEntry['harness']
  status: ThreadRunStatus
  kind: TaskCenterKind
  outcome?: NonNullable<ThreadEntry['lastTurnOutcome']>['outcome']
  detail: string
  updatedAt: number
  pendingCount: number
}

const RUNNING = new Set<ThreadRunStatus>(['starting', 'streaming', 'compacting'])

export function pendingCountForThread(queue: readonly ExtensionUiRequest[], threadId: string): number {
  return queue.filter((request) => request.threadId === threadId && !request.dismissed).length
}

export function timelineLooksFinished(items: readonly TimelineItem[] | undefined): boolean {
  if (!items?.length) return false
  const hasUser = items.some((item) => item.role === 'user')
  if (!hasUser) return false
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (!item || item.role === 'notice') continue
    return item.role === 'assistant' || item.role === 'change-summary'
  }
  return false
}

export function classifyTask(input: {
  status: ThreadRunStatus
  pendingCount: number
  outcome?: NonNullable<ThreadEntry['lastTurnOutcome']>['outcome']
  finished: boolean
}): TaskCenterKind | null {
  if (input.pendingCount > 0 || input.status === 'waiting_ui') return 'waiting'
  if (RUNNING.has(input.status)) return 'running'
  if (input.status === 'disconnected' || input.status === 'error') return 'interrupted'
  if (input.outcome && input.outcome !== 'success') return 'interrupted'
  if (input.status === 'idle' && (input.outcome === 'success' || input.finished)) return 'completed'
  return null
}

export function buildTaskCenter(input: {
  threads: readonly ThreadEntry[]
  projects: readonly { id: string; name: string }[]
  pending: readonly ExtensionUiRequest[]
  timelines?: Readonly<Record<string, readonly TimelineItem[] | undefined>>
  now?: number
}): TaskCenterItem[] {
  const names = new Map(input.projects.map((project) => [project.id, project.name]))
  const items: TaskCenterItem[] = []
  for (const thread of input.threads) {
    if (thread.archived) continue
    const pendingCount = pendingCountForThread(input.pending, thread.id)
    const kind = classifyTask({
      status: thread.status,
      pendingCount,
      outcome: thread.lastTurnOutcome?.outcome,
      finished: Boolean(thread.lastTurnEndedAt),
    })
    if (!kind) continue
    const detail = kind === 'waiting'
      ? `${pendingCount || 1} 项待处理`
      : kind === 'running'
        ? '这一轮还没有结束'
        : kind === 'interrupted'
          ? (thread.lastError || thread.lastTurnOutcome?.reason ||
            (thread.lastTurnOutcome?.outcome === 'aborted' ? '已停止' : thread.lastTurnOutcome?.outcome === 'failed' ? '执行失败' : '连接已断开'))
          : thread.lastTurnOutcome ? '最近完成' : '历史回合已结束，结果未知'
    items.push({
      threadId: thread.id,
      projectId: thread.projectId,
      projectName: names.get(thread.projectId) ?? '未知项目',
      title: thread.title,
      harness: thread.harness,
      status: thread.status,
      kind,
      outcome: thread.lastTurnOutcome?.outcome,
      detail,
      updatedAt: thread.updatedAt,
      pendingCount,
    })
  }
  const rank: Record<TaskCenterKind, number> = { waiting: 0, running: 1, interrupted: 2, completed: 3 }
  return items.sort((a, b) => rank[a.kind] - rank[b.kind] || b.updatedAt - a.updatedAt)
}
