import { describe, expect, it } from 'vitest'
import { buildTaskCenter, classifyTask, timelineLooksFinished } from '../src/shared/task-center'
import { localCitations, presentContextUsage } from '../src/shared/context-detail'
import { memoryHasSecret, memoryPreview, normalizeMemoryDraft } from '../src/shared/project-memory'
import { renderWorkflowTemplate, WORKFLOW_TEMPLATES } from '../src/shared/workflow-templates'
import { decideVerificationRun } from '../src/shared/verification'
import { planRestoreEntries } from '../src/shared/checkpoint-plan'
import { describeDirtyBaseline, reviewCompareStart } from '../src/shared/compare-plan'
import { sessionPaneNeedsReview, MIN_SPLIT_PAIR } from '../src/shared/workbench-layout'

describe('batch B and C decisions', () => {
  it('does not treat an idle empty session as success', () => {
    expect(timelineLooksFinished([])).toBe(false)
    expect(classifyTask({ status: 'idle', pendingCount: 0, finished: false })).toBeNull()
    expect(classifyTask({ status: 'idle', pendingCount: 0, finished: true })).toBe('completed')
    expect(classifyTask({ status: 'streaming', pendingCount: 1, finished: false })).toBe('waiting')
    expect(classifyTask({ status: 'disconnected', pendingCount: 0, finished: true })).toBe('interrupted')
    const opened = buildTaskCenter({
      threads: [{
        id: 't', projectId: 'p', title: '读过', harness: 'pi', cwd: 'E:/p', thinkingLevel: 'medium',
        createdAt: 1, updatedAt: 2, status: 'idle',
      }],
      projects: [{ id: 'p', name: 'P' }],
      pending: [],
      timelines: { t: [{ id: 'a', role: 'assistant', parts: [], toolCalls: {}, streaming: false, timestamp: 1 }] },
    })
    expect(opened.some((item) => item.kind === 'completed')).toBe(false)
    const ordered = buildTaskCenter({
      threads: [
        { id: 'done', projectId: 'p', title: '完成', harness: 'pi', cwd: 'E:/p', thinkingLevel: 'medium', createdAt: 1, updatedAt: 9, status: 'idle', lastTurnEndedAt: 9 },
        { id: 'wait', projectId: 'p', title: '审批', harness: 'pi', cwd: 'E:/p', thinkingLevel: 'medium', createdAt: 1, updatedAt: 1, status: 'waiting_ui' },
      ],
      projects: [{ id: 'p', name: 'P' }],
      pending: [],
    })
    expect(ordered[0]?.kind).toBe('waiting')
    const sameSession = buildTaskCenter({
      threads: [{ id: 'one', projectId: 'p', title: '同一会话', harness: 'pi', cwd: 'E:/p', thinkingLevel: 'medium', createdAt: 1, updatedAt: 2, status: 'waiting_ui' }],
      projects: [{ id: 'p', name: 'P' }],
      pending: [
        { id: 'a', threadId: 'one', method: 'confirm', title: '一', message: '', dismissed: false, createdAt: 1 },
        { id: 'b', threadId: 'one', method: 'confirm', title: '二', message: '', dismissed: false, createdAt: 2 },
      ] as never,
    })
    expect(sameSession).toHaveLength(1)
    expect(sameSession[0]?.pendingCount).toBe(2)
    const twoProjects = buildTaskCenter({
      threads: [
        { id: 'a', projectId: 'p1', title: '甲', harness: 'pi', cwd: 'E:/p1', thinkingLevel: 'medium', createdAt: 1, updatedAt: 3, status: 'waiting_ui' },
        { id: 'b', projectId: 'p1', title: '乙', harness: 'pi', cwd: 'E:/p1', thinkingLevel: 'medium', createdAt: 1, updatedAt: 2, status: 'streaming' },
        { id: 'c', projectId: 'p2', title: '丙', harness: 'omp', cwd: 'E:/p2', thinkingLevel: 'medium', createdAt: 1, updatedAt: 1, status: 'disconnected', lastError: '断线' },
      ],
      projects: [{ id: 'p1', name: '一' }, { id: 'p2', name: '二' }],
      pending: [
        { id: 'r1', threadId: 'a', method: 'confirm', title: '一', message: '', dismissed: false, createdAt: 1 },
        { id: 'r2', threadId: 'a', method: 'confirm', title: '二', message: '', dismissed: true, createdAt: 2 },
      ] as never,
    })
    expect(twoProjects.filter((item) => item.threadId === 'a')).toHaveLength(1)
    expect(twoProjects.find((item) => item.threadId === 'a')?.pendingCount).toBe(1)
    expect(twoProjects.find((item) => item.threadId === 'c')?.kind).toBe('interrupted')
    expect(twoProjects.find((item) => item.threadId === 'b')?.kind).toBe('running')
  })

  it('hides a percentage when the context window is missing or zero', () => {
    expect(presentContextUsage(undefined).usedLabel).toBe('未提供')
    expect(presentContextUsage({ tokens: 10, contextWindow: 0, percent: 50 }).percent).toBeNull()
    expect(presentContextUsage({ tokens: 50, contextWindow: 100, percent: null }).percent).toBe(50)
    expect(presentContextUsage({ tokens: 1200, contextWindow: 4000, percent: null }).remainingLabel).toBe((2800).toLocaleString('zh-CN'))
    expect(localCitations('请看 @src/app.ts 和 @src/app.ts @README.md')).toEqual(['src/app.ts', 'README.md'])
    expect(localCitations('看 @src/a.ts#L1-L4')).toEqual(['src/a.ts#L1-L4'])
  })

  it('rejects secret-like memory and renders templates without running them', () => {
    expect(memoryHasSecret('token = abc')).toBe(true)
    expect(memoryHasSecret('Token 用量按调用计')).toBe(false)
    expect(() => normalizeMemoryDraft({ projectId: 'p', kind: 'todo', body: 'api_key=sk-testvalue' })).toThrow(/密钥/)
    const preview = memoryPreview([normalizeMemoryDraft({ projectId: 'p', kind: 'convention', body: '用 pnpm' })])
    expect(preview.text).toContain('用 pnpm')
    const review = WORKFLOW_TEMPLATES[0]!
    expect(renderWorkflowTemplate(review, { 范围: 'src' }).missing).toEqual(['关注点'])
    expect(renderWorkflowTemplate(review, { 范围: 'src', 关注点: '错误处理' }).text).toContain('错误处理')
  })

  it('blocks automatic high-risk verification and explains a dirty compare baseline', () => {
    expect(decideVerificationRun({ command: 'git reset --hard', preset: 'auto', automatic: true }).allowed).toBe(false)
    expect(decideVerificationRun({ command: 'npm test', preset: 'readonly', automatic: false }).allowed).toBe(false)
    expect(reviewCompareStart({ task: '', engines: [], baseline: null, dirtyPaths: [] }).ok).toBe(false)
    expect(describeDirtyBaseline(['a.ts'])).toContain('不会进入方案')
    const version = { presence: 'bytes' as const, bytes: 1, sha256: 'b', type: 'file' as const }
    const plan = planRestoreEntries({
      files: [{ path: 'a.ts', kind: 'modify', origin: 'unstaged', before: version, after: { ...version, sha256: 'e' } }],
      selected: ['a.ts'],
      currentByPath: new Map([['a.ts', { ...version, sha256: 'changed' }]]),
      baseline: 'worktree',
      confirmedDeletes: new Set<string>(),
    })
    expect(plan.entries[0]?.action).toBe('blocked')
    expect(plan.entries[0]?.reason).toContain('不一致')
    expect(sessionPaneNeedsReview(MIN_SPLIT_PAIR - 1)).toBe(true)
    expect(sessionPaneNeedsReview(MIN_SPLIT_PAIR)).toBe(false)
  })
})

describe('Task center outcome and context boundaries', () => {
  it('keeps stopped, failed and disconnected turns distinct from a successful idle turn', () => {
    const outcomes = ['success', 'failed', 'aborted', 'disconnected'] as const
    const tasks = buildTaskCenter({
      projects: [{ id: 'p', name: 'P' }], pending: [],
      threads: outcomes.map((outcome, i) => ({
        id: outcome, projectId: 'p', title: outcome, harness: 'pi', cwd: 'P', thinkingLevel: 'medium',
        createdAt: 1, updatedAt: i, status: 'idle', lastTurnEndedAt: i,
        lastTurnOutcome: { turnId: outcome, outcome, endedAt: i, reason: null },
      })),
    })
    expect(tasks.map(item => item.detail)).toEqual(['连接已断开', '已停止', '执行失败', '最近完成'])
  })

  it('shows the known limit when used tokens are missing and preserves a real zero', () => {
    const unknown = presentContextUsage({ tokens: null, contextWindow: 4000, percent: 75 })
    expect(unknown.limitLabel).toBe((4000).toLocaleString('zh-CN'))
    expect(unknown.usedLabel).toBe('未提供')
    expect(unknown.percent).toBeNull()
    expect(presentContextUsage({ tokens: 0, contextWindow: 4000, percent: null }).percent).toBe(0)
  })
})
